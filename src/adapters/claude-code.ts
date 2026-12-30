// Claude Code adapter — reference adapter, closest mapping to UnifiedEvent
// SDK: @anthropic-ai/claude-agent-sdk
// Auth: SDK manages internally (OAuth, cached credentials, ANTHROPIC_API_KEY)

// SDK is an optional peer dependency — import only types at the top level
// (erased at compile time) and load the runtime `query` value lazily inside
// execute(), so importing this module (and the package's main entry, which
// re-exports the adapter) never statically requires the SDK. Consumers needing
// the SDK's in-process MCP primitives import them directly from
// `@anthropic-ai/claude-agent-sdk` (createSdkMcpServer, tool).
import type {
  SDKMessage,
  SDKUserMessage,
  Options,
  Query,
  SdkPluginConfig,
  HookCallback,
  HookCallbackMatcher,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  RuntimeAdapter,
  RuntimeExecuteParams,
  UnifiedEvent,
  NormalizedMessage,
  ContentBlock,
  McpSdkServerConfig,
  McpServerConfig,
  UsageStats,
  TodoItem,
  UserInputRequest,
  UserInputResponse,
  UserInputHandler,
  UserInputQuestion,
  ElicitationRequest,
  ElicitationResponse,
  ImageInput,
  SubagentStatus,
} from '../types.js';
import {
  AdapterInitError,
  AdapterTimeoutError,
  AdapterIdleTimeoutError,
  AdapterAbortError,
  AdapterBackgroundHoldExpiredError,
  type AdapterError,
} from '../types.js';
import { resolveModel, ADAPTIVE_THINKING_ONLY } from '../models.js';
import { redactByOrigin, type OriginEntry, type ValueOrigin } from '../redact.js';
import { checkPeerSdkVersion } from '../sdk-version.js';
import { materializeSkills, type MaterializedSkills } from '../skills-tempdir.js';
import { assertAnthropicMediaType, readImageAsBase64, readImageAsBase64Sync } from '../images-tempdir.js';
import { ensureUsableStdin } from '../stdin-guard.js';
import { createIdleClock, observeAndYield, type IdleClock } from '../idle-clock.js';
import { createRunCaps, capExpiryError, NOOP_CAPS, type RunCaps, type CapExpiry } from '../run-caps.js';
import { validateSubagents, mapSubagentStatus } from '../subagents.js';
import { probePathScope, getClaudeSandboxConfig } from '../path-scope.js';
import {
  checkToolPolicy,
  resolveDeniedGroups,
  probeToolGating,
  resolvePathScopeHiding,
  isPorousCombination,
  porousCombinationWarning,
  CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE,
} from '../tool-groups.js';
import type { ToolGroup, PathScopeField, PathScopeReachClass } from '../tool-groups.js';
import {
  createTaskRegistry,
  createBackgroundHold,
  isMainModelActivity,
  isTeammateTaskType,
  projectBackgroundTasks,
  suppressedBackgroundTaskTypes,
  BACKGROUND_WAKEUP_GRACE_MS,
  MAX_BACKGROUND_HOLD_MS,
} from './claude-code.background-hold.js';

import { claimSdkMcpInstances, releaseSdkMcpInstances, mcpInstanceReuseError } from '../mcp.js';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';

// Re-export generic MCP builder from the library
export { createMcpServer, mcpTool } from '../mcp.js';
export type {
  McpToolDefinition,
  McpToolHandler,
  McpToolResult,
  CreateMcpServerOptions,
  McpServerInstance,
} from '../mcp.js';

// --- Subagent status (M06) ---
//
// The SDK's `SDKTaskNotificationMessage.status` union, mapped onto the unified
// `subagent_completed.status` vocabulary. It is a CLOSED three-value union on the
// verified pin (`completed | failed | stopped`), and `stopped` is native here —
// `Query.stopTask()` is the per-task lever, distinct from a run-level abort — so it
// maps straight onto unified `'stopped'` rather than being collapsed into `'aborted'`.
//
// Anything outside this table is handled by `mapSubagentStatus`, not by this table:
// cancellation-shaped spellings (the `cancelled`/`canceled` the `task_updated` channel
// already shows) become `'aborted'`, and everything else becomes `'failed'` plus one
// drift warning per run. Never `'completed'` — see ../subagents.ts.
const SDK_TASK_STATUS_MAP: Record<string, SubagentStatus> = {
  completed: 'completed',
  failed: 'failed',
  stopped: 'stopped',
};

// --- Built-in tool gating (M18) ---
//
// The consumer declares deny-GROUPS; this table is the only place claude-code's
// SDK tool identifiers are mapped onto them. Groups are engine-neutral, the
// identifiers are not — the mapping always runs group → identifiers, never the
// reverse.
//
// DENY-SHAPED OUTSIDE, ALLOW-SHAPED INSIDE. The adapter derives a RESIDUAL
// ALLOW-LIST on `options.tools` from the non-denied groups and sets
// `options.disallowedTools` only as a backstop. That ordering matters: a bare
// deny enumeration is fail-OPEN on the next built-in Anthropic ships, whereas an
// allow-list blocks a tool this library has never heard of. This is the M18
// residual-allow-list invariant, and it is asserted on the shape handed to the
// SDK, not merely on today's tool set.
//
// The deny rides `options.tools` + `options.disallowedTools` and NEVER the
// `settings.permissions.allow`/`deny` surface, because that surface is shared
// with M15 soft path-scope and with `autoApproveTools` and could therefore be
// re-widened by them. SDK `permissionMode: 'plan'` is still avoided for the
// original reason: it would also defer consumer-curated MCP tools, which M18
// explicitly does not gate.
//
// Every group here is 'soft' — this removes tools from the model's catalog,
// which is a model-behaviour gate, not a sandbox. See src/tool-groups.ts.

/** Task-tracking tool family: TodoWrite (legacy, full-list-replace) plus the
 *  per-item CRUD tools newer Claude models ship instead (accumulated into a
 *  running snapshot — see mergeTaskToolInputIntoSnapshot below). Shared by the
 *  residual allow-list and the assistant-message projection matcher so the two
 *  can never drift apart on a future rename — the same discipline applied to the
 *  Task → Agent rename below. TaskCreate/TaskGet/TaskUpdate/TaskList are
 *  confirmed real tools with a fully-specified schema in
 *  `@anthropic-ai/claude-agent-sdk`'s `sdk-tools.d.ts` (TaskCreateInput etc.) —
 *  this is not speculative. */
export const CLAUDE_CODE_TASK_TRACKING_TOOLS: string[] = [
  'TodoWrite',
  'TaskCreate',
  'TaskGet',
  'TaskUpdate',
  'TaskList',
];

/** The WRITE verbs of that family. The split matters at exactly one place: when a
 *  call merges nothing. For `TaskGet`/`TaskList` that is correct and expected —
 *  they are reads whose answer lives in the tool_result payload this adapter does
 *  not parse, so they stay silent. For a write it means the task-list update was
 *  LOST, which the adapter reports as a `warning`. Gate that on these names, never
 *  on "the merge returned undefined" (M16). */
export const CLAUDE_CODE_TASK_WRITE_TOOLS: string[] = ['TodoWrite', 'TaskCreate', 'TaskUpdate'];

/**
 * Declared task-write fields that carry no todo-list content: identifiers, and the
 * dependency-graph / ownership / metadata keys of `TaskUpdateInput`.
 *
 * A write built ONLY from these legitimately merges nothing — `TaskUpdate({ taskId,
 * addBlockedBy })` reorders the task graph without touching any item's text or
 * status — so it must not be reported as lost state. The warning exists for an
 * UNRECOGNIZED spelling, which is what real drift looks like; firing it on a
 * perfectly handled call would teach consumers to ignore it.
 */
const TASK_NON_TODO_INPUT_KEYS = new Set([
  'taskId',
  'task_id',
  'id',
  'addBlocks',
  'addBlockedBy',
  'owner',
  'metadata',
]);

/**
 * Built-ins belonging to each gated group. Renamed/relocated built-ins list
 * EVERY spelling: a deny that names only one of two live aliases silently fails
 * to fire, and on the allow-list side an unlisted alias silently disappears.
 *
 * The alias authority is the SDK's own canonicalisation map (at 0.3.263:
 * `Task`→`Agent`, `KillShell`/`KillBash`→`TaskStop`,
 * `BashOutput`/`AgentOutput`/`BashOutputTool`/`AgentOutputTool`→`TaskOutput`,
 * `ListPeers`→`ListAgents`, `Brief`→`SendUserMessage`, and the MCP-resource
 * `…Tool` spellings). Audit this table, and CLAUDE_CODE_CORE_TOOLS /
 * CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS / CLAUDE_CODE_UNCLASSIFIED_ENGINE_TOOLS
 * below, on every pin bump — the inventory is maintained by hand, and the unit guard in
 * claude-code.tool-gating.test.ts fails when the SDK's published tool-input
 * schemas name a tool this inventory does not know.
 *
 * These lists together are A01's "Tool inventory classification" table:
 * 56 identifiers plus 12 aliases, 68 names — 41 in groups (`shell` 5,
 * `skills` 1, `file-read` 4, `file-write` 6, `web` 2, `delegation` 3, `orchestration` 2,
 * `product-surface` 10, `product-files` 4, `mcp-resources` 4, counted as
 * identifiers), 7 core and 8 adapter-suppressed (the 4 harness scheduling tools
 * plus the 4 unclassified engine tools — CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS).
 * A name in none of them is unknown and is blocked under any deny.
 */
export const CLAUDE_CODE_TOOL_GROUPS: Record<ToolGroup, string[]> = {
  // A background-process inspection tool IS shell — it reads the output of an
  // OS command. The task inspector/stopper is ONE tool serving shells and
  // subagents alike, so a `shell` deny also takes away reading a subagent's task
  // output; a run that wants delegation without shell accepts that. `Monitor`
  // streams a shell command's output; `REPL` is general-purpose code execution.
  shell: [
    'Bash',
    'TaskOutput',
    'BashOutput',
    'AgentOutput',
    'BashOutputTool',
    'AgentOutputTool',
    'TaskStop',
    'KillBash',
    'KillShell',
    'Monitor',
    'REPL',
  ],
  // `Skill` (M05, M18): its own group. A skill routinely tells the model to run
  // commands, so a `shell` deny also denies `skills` (`shell ⇒ skills`, see
  // impliedGroups in src/tool-groups.ts); a `skills` deny leaves `shell` alone.
  skills: ['Skill'],
  'file-read': ['Read', 'Grep', 'Glob', 'NotebookRead'],
  // `save_memory`-equivalent persistence counts as a write; so does creating or
  // leaving a git worktree, which writes a directory tree.
  'file-write': ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'EnterWorktree', 'ExitWorktree'],
  web: ['WebFetch', 'WebSearch'],
  // Spawning (`Agent`, legacy `Task` — the system:init list still says 'Task'),
  // continuing (`SendMessage`) and enumerating (`ListAgents`, alias `ListPeers`)
  // a helper of THIS run.
  // `SendMessage`/`ListAgents` are DEFERRED — reachable only through the
  // `ToolSearch` discovery gate, listed in no published SDK catalog — so they
  // must be named here explicitly: an inventory derived from what the SDK
  // advertises would omit them and strand every subagent the run spawned.
  delegation: ['Agent', 'Task', 'SendMessage', 'ListAgents', 'ListPeers'],
  // Tools that launch agent work of their own, outside this run's helpers:
  // `Workflow` orchestrates subagents, `RemoteTrigger` starts a remote agent run.
  // Neither M06 deny-propagation nor `subagentsExclusive` reaches what they
  // launch, which is why this adapter implies an `orchestration` deny from the
  // capability groups, `delegation` and `subagentsExclusive` (M18, A01).
  orchestration: ['Workflow', 'RemoteTrigger'],
  // Tools addressing a human UI, the account or the host product rather than the
  // task: plan-mode transitions, review/feedback/design surfaces, onboarding,
  // notifications and proposals. No capability group implies this one — a
  // plan-mode run keeps `EnterPlanMode` and `ExitPlanMode` in the allowlist
  // (`options.tools`) unless `product-surface` itself is denied. Being in the
  // allowlist is not being in the catalog: the plan tools reach the
  // `system:init` catalog only when `canUseTool` is installed (A01).
  'product-surface': [
    'EnterPlanMode',
    'ExitPlanMode',
    'ReportFindings',
    'SendFeedback',
    'ClaudeDesign',
    'ShowOnboardingRolePicker',
    'ReadNotifications',
    'ProposeSkills',
    'ProposeGoal',
    'PushNotification',
  ],
  // Product tools that move local files to or from a human UI, the account or a
  // remote design or project surface, at a path the run does not bound:
  // attachments of out-of-band user messages, artifacts, design and project
  // synchronisation. Path-scope hides this group at both strengths.
  'product-files': [
    'SendUserMessage',
    'Brief',
    'Artifact',
    // Exposed at system:init on 0.3.263 but absent from sdk-tools.d.ts — found by
    // the `sdk-surface-probe` e2e scenario, the only thing that can see such names.
    'DesignSync',
    'Projects',
  ],
  // The engine's OWN built-ins about MCP (M04): listing a server's resources,
  // reading a resource or a resource directory, refreshing the MCP tool list.
  // They carry no server prefix, so they are built-ins, not consumer MCP tools —
  // a consumer's `mcp__*` tools are never gated by group. Every spelling listed.
  'mcp-resources': [
    'ListMcpResourcesTool',
    'ListMcpResources',
    'ReadMcpResourceTool',
    'ReadMcpResource',
    'ReadMcpResourceDirTool',
    'ReadMcpResourceDir',
    'RefreshMcpTools',
  ],
};

/**
 * Harness scheduling built-ins the adapter HARD-SUPPRESSES on every run (A01,
 * "Scheduling (harness) — hard-suppressed"; AC
 * `ac-the-claude-code-adapter-does-not-offer-t`). They are session-scoped,
 * in-memory timers that re-invoke the session later — inert under a headless
 * drive: the adapter closes the session at `result`, the CLI exits and the
 * timer dies with it. The model is told "the harness re-invokes you", ends its
 * turn, and the planned work is lost without any error (M13: inert-harness-tool
 * → silent lost work). So they are never offered to the model, with no config
 * gate to re-enable them.
 *
 * Suppression rides `options.disallowedTools` (always set, subagents included)
 * with `CLAUDE_CODE_DISABLE_CRON=1` in `options.env` as defence in depth for
 * `Cron*`. The env var alone is not enough: `ScheduleWakeup` has no `isEnabled`
 * gate in the CLI. `Monitor` is NOT part of this family — it works headless.
 */
export const CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS: string[] = [
  'ScheduleWakeup',
  'CronCreate',
  'CronList',
  'CronDelete',
];

/**
 * Engine tools the adapter has NOT YET CLASSIFIED — always removed (A01,
 * "Engine tools the adapter has not yet classified"; AC
 * `ac-the-claude-code-adapter-does-not-offe` for `McpTaskCheck` / `SavePlugin`,
 * `ac-the-claude-code-adapter-does-not-offer-sendtoproject` for `SendToProject` /
 * `SendToProjectContext`). At SDK 0.3.358 the engine advertises `McpTaskCheck`
 * and `SavePlugin` at `system:init`; CLI 2.1.358 advertises `SendToProject` and
 * `SendToProjectContext` only when `canUseTool` is installed (the control catalog
 * of `sdk-surface-probe` leg 4, A01 L7 finding (s)) — on this adapter, any run
 * with `onUserInput` (or `onElicitation`) wired. None of the four has an input
 * schema in `sdk-tools.d.ts` 0.3.358, so what any of them reaches is unknown.
 * They are removed on every run only through `options.disallowedTools`
 * (subagents included) — there is no environment variable that turns them off
 * and no config gate to re-enable them, a run with no tool policy included.
 * Putting any of them into a
 * group by name would loosen M18's gates (a plugin can bring hooks, skills and
 * MCP servers; `mcp-resources` does not cover tasks); such a move needs evidence
 * of what the tool touches. Classification: adapter-suppressed (pending
 * verification).
 */
export const CLAUDE_CODE_UNCLASSIFIED_ENGINE_TOOLS: string[] = [
  'McpTaskCheck',
  'SavePlugin',
  'SendToProject',
  'SendToProjectContext',
];

/**
 * The single adapter-suppressed set (A01 classification table): the harness
 * scheduling tools plus the unclassified engine tools. Never offered, whatever
 * is requested — it feeds every `disallowedTools` the adapter sends (run and
 * subagents), the auto-approval strip, the known-builtins inventory and the
 * path-scope restore filter. CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS keeps its own,
 * scheduling-only meaning (paired with `CLAUDE_CODE_DISABLE_CRON`).
 */
export const CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS: string[] = [
  ...CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS,
  ...CLAUDE_CODE_UNCLASSIFIED_ENGINE_TOOLS,
];

/**
 * MCP server keys the claude-code CLI reserves for its own built-in servers (A01/M04).
 * The CLI's `workspace` server carries shell and web-fetch tools, so a consumer
 * server under that key would collide with it — and, under soft path-scope, the
 * per-server allow rule generated for it would re-admit those built-ins. A consumer
 * server keyed here is therefore never passed to the SDK; the run emits one
 * `warning` naming it instead. Applies to every run, not only path-scoped ones.
 */
export const CLAUDE_CODE_RESERVED_MCP_SERVER_KEYS: readonly string[] = ['workspace'];

/**
 * The identifier the CLI gives a consumer MCP server's tools (`mcp__<name>__<tool>`):
 * the `mcpServers` key with every character outside `[A-Za-z0-9_-]` replaced by `_`.
 * The CLI compares a permission rule's server name UNNORMALIZED, so a rule must be
 * written with this form — the raw key misses e.g. `my.server`.
 */
export function claudeCodeMcpServerIdentifier(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * The soft path-scope allow rule that pre-approves every tool of one consumer MCP
 * server (M15/A01): always the per-server form `mcp__<name>__*`. Never a bare
 * `mcp__<name>` (the CLI splits on `__`, so `my__srv` would be misparsed) and never
 * a server-less `mcp__*` (the CLI skips a wildcard allow rule naming no server).
 */
export function claudeCodeMcpAllowRule(key: string): string {
  return `mcp__${claudeCodeMcpServerIdentifier(key)}__*`;
}

/** Resolves a path to its canonical spelling; `realpathSync.native` by default. */
export type ClaudeCodePathRealpath = (p: string) => string;

/** True for the errors that mean "this path (or a segment of it) does not exist". */
function isMissingPathError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * The spellings a soft/hard path-scope rule is emitted in for one absolute path
 * (M15/A01, *Spelling of a path rule*): `[p]`, or `[p, real]` when the path's
 * canonical spelling differs from the one given (a symlinked prefix, e.g. macOS
 * `/var/…` → `/private/var/…`). Never a duplicate; the given spelling comes first.
 *
 * - `p` exists: `real = realpath(p)`.
 * - `p` does not exist (D26): `real` = `realpath` of the longest existing ancestor
 *   + the remaining segments unchanged, so a not-yet-created `disallowedPaths`
 *   directory under a symlinked prefix is still denied in the other spelling.
 * - A `realpath` error on an ancestor other than "does not exist" never aborts
 *   the run: the path keeps its one given spelling.
 *
 * Pure apart from the injected `realpath` (unit tests pass a fake one).
 */
export function claudeCodePathRuleSpellings(
  p: string,
  realpath: ClaudeCodePathRealpath = realpathSync.native,
): string[] {
  let real: string | undefined;
  try {
    real = realpath(p);
  } catch (err) {
    if (!isMissingPathError(err)) return [p];
    // D26: walk up to the longest existing ancestor, keeping the rest verbatim.
    const rest: string[] = [basename(p)];
    let ancestor = dirname(p);
    for (;;) {
      try {
        real = join(realpath(ancestor), ...rest);
        break;
      } catch (ancestorErr) {
        if (!isMissingPathError(ancestorErr)) return [p];
        const parent = dirname(ancestor);
        if (parent === ancestor) return [p];
        rest.unshift(basename(ancestor));
        ancestor = parent;
      }
    }
  }
  if (real === undefined || real === '' || real === p || real === resolvePath(p)) return [p];
  return [p, real];
}

/**
 * One path-scope permission rule. The CLI reads a single leading `/` in a rule
 * path as relative to the settings location (A01 L7), so an absolute `p` is
 * written with a doubled leading slash: `Read(//<abs>/**)`, `Edit(//<abs>/**)`.
 * No rule ever names `Write(`: `Edit(…)` also bounds `Write`.
 */
export function claudeCodePathRule(tool: 'Read' | 'Edit', p: string): string {
  return `${tool}(/${p}/**)`;
}

/**
 * The `realpath` the path-scope block resolves rule spellings with. A module-level
 * seam so adapter-level unit tests can stay platform-independent (e.g. identity on
 * macOS, where `/tmp` and `tmpdir()` sit under symlinks). Not re-exported from
 * `src/index.ts`.
 */
let claudeCodePathRealpath: ClaudeCodePathRealpath = realpathSync.native;

/** Test seam: replace the path-scope `realpath`; no argument restores the default. */
export function setClaudeCodePathRealpathForTests(fn?: ClaudeCodePathRealpath): void {
  claudeCodePathRealpath = fn ?? realpathSync.native;
}

/**
 * The deny list actually sent to the SDK: the run's group deny (if any) plus the
 * adapter-suppressed tools (harness scheduling and unclassified engine tools —
 * CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS), deduplicated. The single place the suppression
 * is unioned in — the run options, every subagent definition and the
 * auto-approval strip all go through it.
 */
function effectiveDeny(...lists: readonly (readonly string[] | undefined)[]): string[] {
  return [...new Set([...lists.flatMap((l) => l ?? []), ...CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS])];
}

/**
 * The `core` built-ins (M18 L1, A01 classification table): kept under every
 * deny, because the run itself depends on them — task tracking, the
 * `ToolSearch` discovery gate through which the model loads deferred built-ins
 * (`SendMessage`, `ListAgents`, the TaskCreate/TaskUpdate family), and asking
 * the user. Exactly seven names; every other known built-in is in a group or
 * adapter-suppressed. Fail-closed applies to the UNKNOWN: a name in none of the
 * lists is never on the residual allow-list.
 */
export const CLAUDE_CODE_CORE_TOOLS: string[] = [
  ...CLAUDE_CODE_TASK_TRACKING_TOOLS,
  'ToolSearch',
  'AskUserQuestion',
];

/** Every built-in this library knows about. */
export function claudeCodeKnownBuiltins(): string[] {
  return [
    ...CLAUDE_CODE_CORE_TOOLS,
    ...CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS,
    ...Object.values(CLAUDE_CODE_TOOL_GROUPS).flat(),
  ];
}

/** One identifier's path-scope reach class at the soft gate and at a confirmed hard gate. */
export interface ClaudeCodeReach {
  soft: PathScopeReachClass;
  hard: PathScopeReachClass;
}

const REACH_NONE: ClaudeCodeReach = { soft: 'none', hard: 'none' };
const REACH_PATH_RULED: ClaudeCodeReach = { soft: 'path-ruled', hard: 'path-ruled' };
/** Unconfinable under permission rules; bounded by the OS sandbox at a hard gate. */
const REACH_SANDBOXED: ClaudeCodeReach = { soft: 'unconfinable', hard: 'path-ruled' };
const REACH_UNCONFINABLE: ClaudeCodeReach = { soft: 'unconfinable', hard: 'unconfinable' };

/**
 * The per-identifier reach table (A01 "Tool inventory classification", reach
 * columns; class meanings M15 L1): every name the inventory gives a group or the
 * core — aliases included, each carrying its identifier's classes — mapped to its
 * reach class at the soft gate and at a confirmed hard gate.
 *
 * - `Monitor` at hard is `path-ruled`: the OS sandbox bounds the subprocess it
 *   starts (measured live 2026-12-27).
 * - `REPL` and `Skill` at hard are `open (pending verification)`: no surface is
 *   named yet that bounds them (neither is shown to run what it executes as a
 *   sandboxed subprocess, and no permission rule names a path argument of
 *   theirs). Both count as `path-ruled` at hard until the
 *   verification lands, so they stay `REACH_SANDBOXED` and `shell` and
 *   `skills` stay visible at hard. Should the sandbox be shown not to reach
 *   them, they become `unconfinable` at hard and the hiding rule hides `shell`
 *   and `skills` at hard too.
 * - `NotebookEdit` is `path-ruled` at both strengths: the `Edit(…)` rule
 *   bounds it (allow and deny, measured live 2026-12-27).
 * - The `product-files` identifiers (`SendUserMessage`/`Brief`, `Artifact`,
 *   `DesignSync`, `Projects`) move local files at paths the run does not bound:
 *   `unconfinable` at both strengths, so path-scope hides `product-files` at
 *   soft and at hard. The rest of `product-surface` (`ClaudeDesign` included)
 *   is `none`.
 * - The adapter-suppressed names are never offered, take no part in the hiding
 *   rule and are not in this table.
 *
 * Under any requested path-scope a name absent from this table is not offered:
 * {@link buildClaudeCodeToolPolicy} keeps only names it lists. The groups the
 * hiding rule hides per strength (`pathScopeHiddenGroups` in src/tool-groups.ts)
 * are exactly the groups holding an `unconfinable` identifier here; a unit test
 * holds the two equal.
 */
export const CLAUDE_CODE_REACH: Readonly<Record<string, ClaudeCodeReach>> = {
  // shell
  Bash: REACH_SANDBOXED,
  TaskOutput: REACH_NONE,
  BashOutput: REACH_NONE,
  AgentOutput: REACH_NONE,
  BashOutputTool: REACH_NONE,
  AgentOutputTool: REACH_NONE,
  TaskStop: REACH_NONE,
  KillBash: REACH_NONE,
  KillShell: REACH_NONE,
  Monitor: REACH_SANDBOXED, // hard: path-ruled (measured)
  REPL: REACH_SANDBOXED, // hard: open (pending verification) — counts as path-ruled until verified
  // skills
  Skill: REACH_SANDBOXED, // hard: open (pending verification) — counts as path-ruled until verified
  // file-read
  Read: REACH_PATH_RULED,
  Grep: REACH_PATH_RULED,
  Glob: REACH_PATH_RULED,
  NotebookRead: REACH_PATH_RULED,
  // file-write — the worktree tools create the worktree at a fixed place under `cwd`
  Write: REACH_PATH_RULED,
  Edit: REACH_PATH_RULED,
  MultiEdit: REACH_PATH_RULED,
  // path-ruled at both strengths, bounded by `Edit(…)`. No withhold branch.
  NotebookEdit: REACH_PATH_RULED,
  EnterWorktree: REACH_NONE,
  ExitWorktree: REACH_NONE,
  // web
  WebFetch: REACH_NONE,
  WebSearch: REACH_NONE,
  // delegation — reach equals the run's (M06)
  Agent: REACH_NONE,
  Task: REACH_NONE,
  SendMessage: REACH_NONE,
  ListAgents: REACH_NONE,
  ListPeers: REACH_NONE,
  // orchestration — outside M06's propagation, no surface bounds them
  Workflow: REACH_UNCONFINABLE,
  RemoteTrigger: REACH_UNCONFINABLE,
  // product-surface
  EnterPlanMode: REACH_NONE,
  ExitPlanMode: REACH_NONE,
  ReportFindings: REACH_NONE,
  SendFeedback: REACH_NONE,
  ClaudeDesign: REACH_NONE,
  ShowOnboardingRolePicker: REACH_NONE,
  ReadNotifications: REACH_NONE,
  ProposeSkills: REACH_NONE,
  ProposeGoal: REACH_NONE,
  PushNotification: REACH_NONE,
  // product-files
  SendUserMessage: REACH_UNCONFINABLE,
  Brief: REACH_UNCONFINABLE,
  Artifact: REACH_UNCONFINABLE,
  DesignSync: REACH_UNCONFINABLE,
  Projects: REACH_UNCONFINABLE,
  // mcp-resources
  ListMcpResourcesTool: REACH_NONE,
  ListMcpResources: REACH_NONE,
  ReadMcpResourceTool: REACH_NONE,
  ReadMcpResource: REACH_NONE,
  ReadMcpResourceDirTool: REACH_NONE,
  ReadMcpResourceDir: REACH_NONE,
  RefreshMcpTools: REACH_NONE,
  // core
  TodoWrite: REACH_NONE,
  TaskCreate: REACH_NONE,
  TaskGet: REACH_NONE,
  TaskUpdate: REACH_NONE,
  TaskList: REACH_NONE,
  ToolSearch: REACH_NONE,
  AskUserQuestion: REACH_NONE,
};

/**
 * The reach class of one name at one confirmed gate strength, or `undefined` for
 * a name the reach table does not list (unknown — blocked under path-scope).
 */
export function claudeCodeReachClass(
  name: string,
  strength: 'soft' | 'hard',
): PathScopeReachClass | undefined {
  return Object.prototype.hasOwnProperty.call(CLAUDE_CODE_REACH, name) ? CLAUDE_CODE_REACH[name][strength] : undefined;
}

/** The path-scope inputs of {@link buildClaudeCodeToolPolicy}: present iff path-scope is requested. */
export interface ClaudeCodePathScopePolicy {
  /**
   * The groups path-scope hides at the run's strength after degradation, less
   * every group the layer-1 deny removes (`resolvePathScopeHiding(…).hidden`).
   */
  hiddenGroups: readonly ToolGroup[];
  /** The identifiers of a hidden group `autoApproveTools` restored. */
  restored: readonly string[];
}

/**
 * The residual allow-list + its deny backstop.
 *
 * Takes the EFFECTIVE (layer-1) deny set as given — it adds no implication of its
 * own. `runSession` passes the resolved groups plus the implied groups, read
 * through `probeToolGating` exactly as the probe reports them — `skills` from a
 * `shell` deny, `orchestration` (A01/M18 L2), and `product-files` from a file
 * deny — and every subagent definition is narrowed against the result.
 *
 * `pathScope` is passed whenever path-scope is requested (A01 — the residual tool
 * list is always built). The hidden groups are left out of `allow` — hiding is
 * an omission from `options.tools`, never a `disallowedTools` entry, so `deny`
 * carries only the layer-1 deny — and the restored identifiers are added back.
 * Under path-scope `allow` also keeps only names {@link CLAUDE_CODE_REACH} lists,
 * so a name missing from the reach table is never offered.
 *
 * Returns `undefined` when nothing is denied and path-scope is not requested —
 * the caller then leaves `options.tools` unset (the SDK default catalogue).
 * `options.disallowedTools` is set regardless: it always carries
 * CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS (harness scheduling plus unclassified
 * engine tools), so an ungated run is identical to the pre-M18 behaviour except
 * for that one field. The suppressed names never appear in `allow`: the residual
 * is core ∪ groups only.
 */
export function buildClaudeCodeToolPolicy(
  deniedGroups: readonly ToolGroup[],
  pathScope?: ClaudeCodePathScopePolicy,
): { allow: string[]; deny: string[] } | undefined {
  if (deniedGroups.length === 0 && pathScope === undefined) return undefined;
  const denied = new Set(deniedGroups);
  const hidden = new Set((pathScope?.hiddenGroups ?? []).filter((g) => !denied.has(g)));

  const deny = [...denied].flatMap((g) => CLAUDE_CODE_TOOL_GROUPS[g]);
  const deniedNames = new Set(deny);
  const residual = [
    ...CLAUDE_CODE_CORE_TOOLS,
    ...(Object.keys(CLAUDE_CODE_TOOL_GROUPS) as ToolGroup[])
      .filter((g) => !denied.has(g) && !hidden.has(g))
      .flatMap((g) => CLAUDE_CODE_TOOL_GROUPS[g]),
  ];
  if (pathScope === undefined) return { allow: residual, deny };

  // A restored identifier is one of a hidden group's names; one a deny removed,
  // or one the adapter suppresses, is never re-admitted.
  const hiddenNames = new Set([...hidden].flatMap((g) => CLAUDE_CODE_TOOL_GROUPS[g]));
  const restored = pathScope.restored.filter(
    (t) => hiddenNames.has(t) && !deniedNames.has(t) && !CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS.includes(t),
  );
  const allow = [...new Set([...residual, ...restored])].filter((t) =>
    Object.prototype.hasOwnProperty.call(CLAUDE_CODE_REACH, t),
  );
  return { allow, deny };
}

/**
 * The identifiers that get a by-name `allow` rule at a confirmed hard gate only
 * (A01 — Hard gate): the OS sandbox bounds the subprocesses `Bash` and `Monitor`
 * start, and `REPL`/`Skill` count as path-ruled at hard until their verification
 * lands, so all four stay callable at hard. Each gets its rule only while it is
 * on the residual list — a `shell` deny removes all four (`shell ⇒ skills`), a
 * `skills` deny removes `Skill`.
 */
const CLAUDE_CODE_HARD_NAME_RULE_TOOLS: readonly string[] = ['Bash', 'Monitor', 'REPL', 'Skill'];

/**
 * The by-name `permissions.allow` rules of the path-scope gate at either strength
 * (A01 — "By-name `allow` rules make every visible built-in callable"; both
 * strengths run `dontAsk`), in residual-list order: one rule per identifier of
 * `residual` (the run's residual `options.tools`, {@link buildClaudeCodeToolPolicy}'s
 * `allow`) whose reach class is `none` in {@link CLAUDE_CODE_REACH}, under every
 * name the inventory gives it, aliases included, so the web tools get `WebFetch`
 * and `WebSearch` by name and never a wildcard; plus one rule per identifier
 * `autoApproveTools` restored that made it onto the residual list. At strength
 * `hard` only, `Bash`, `Monitor`, `REPL` and `Skill` get a rule too when they are
 * on the residual list.
 *
 * `AskUserQuestion` gets no rule: the `PreToolUse` bridge answers it before the
 * permission stage. A `path-ruled` file tool gets none either — the `Read(…)`/
 * `Edit(…)` path rules for `cwd ∪ allowedPaths` are what make it callable, and
 * only inside the ceiling. Because the input is the residual list, no rule ever
 * names an identifier a layer-1 deny removed or path-scope still hides.
 */
export function claudeCodeAllowNameRules(
  residual: readonly string[],
  restored: readonly string[],
  strength: 'soft' | 'hard',
): string[] {
  const restoredSet = new Set(restored);
  return [
    ...new Set(
      residual.filter(
        (t) =>
          t !== 'AskUserQuestion' &&
          (claudeCodeReachClass(t, 'soft') === 'none' ||
            restoredSet.has(t) ||
            (strength === 'hard' && CLAUDE_CODE_HARD_NAME_RULE_TOOLS.includes(t))),
      ),
    ),
  ];
}

/**
 * Intersect one subagent definition's toolset with the run's effective policy.
 *
 * `tools` (the definition's own allow-list) is narrowed to what the run still
 * permits; when the definition names none, it inherits the run's residual
 * allow-list rather than the SDK's full default. `disallowedTools` unions the
 * run's denied built-ins on top of the definition's own, as a backstop matching
 * the parent run's shape.
 *
 * Under path-scope `toolPolicy` is the path-scope residual list
 * ({@link buildClaudeCodeToolPolicy} with the hidden groups and restored
 * identifiers), so a definition naming a hidden tool (`Bash` under soft
 * path-scope) does not get it — an allow-list cannot hand back a tool the run
 * never held (M06) — unless the parent restored it through `autoApproveTools`,
 * in which case it is on the residual list and the definition keeps it.
 *
 * When the run denies nothing and path-scope is not requested, `tools` passes through unchanged (minus the
 * adapter-suppressed tools) and `disallowedTools` still carries
 * CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS — a subagent gets the same hard
 * suppression as its parent.
 *
 * **The narrowing covers BUILT-INS ONLY — an `mcp__*` name passes through.**
 * Every name in a tool group is a built-in — `mcp-resources` included, whose
 * members carry no server prefix — so an MCP tool is not something a group can
 * deny; M06 says a subagent inherits the run's MCP servers "filtered by its own
 * toolset", which requires those names to survive this intersection or the
 * filter has nothing left to filter with. Dropping them anyway was a bug: a
 * definition whose toolset is mostly MCP came back with `tools: []` the moment
 * ANY group was denied, and an empty array reads as "no tools" to the SDK
 * rather than "inherit" — so the subagent was spawned unable to reach anything.
 *
 * The predicate is deliberately "is this MCP", NOT "is this absent from the
 * built-in list". Enforcement here is a RESIDUAL ALLOW-LIST, not a deny-list:
 * a built-in this library has never heard of — a new one landing in an SDK
 * bump — must still be BLOCKED, so an upgrade degrades toward safety. The two
 * predicates differ on exactly that case, which is the case the rule exists
 * for.
 */
export function subagentToolPolicy(
  agent: { tools?: string[]; disallowedTools?: string[] },
  toolPolicy: { allow: string[]; deny: string[] } | undefined,
): { tools?: string[]; disallowedTools?: string[] } {
  const disallowedTools = effectiveDeny(agent.disallowedTools, toolPolicy?.deny);
  if (!toolPolicy) {
    const denied = new Set(disallowedTools);
    return {
      ...(agent.tools ? { tools: agent.tools.filter((t) => !denied.has(t)) } : {}),
      disallowedTools,
    };
  }
  const allowed = new Set(toolPolicy.allow);
  const tools = agent.tools
    ? agent.tools.filter((t) => t.startsWith('mcp__') || allowed.has(t))
    : toolPolicy.allow;
  return { tools, disallowedTools };
}

/**
 * The outbound `SendMessage` predicate (M06/A01): does `to` resolve to a subagent
 * this run spawned? Accepts the task id, the `name` the model gave at spawn, or an
 * unambiguous prefix of a task id (the SDK's own listings show a short id). Anything
 * else — a peer session, a teammate, another session's agent — is not this run's to
 * address.
 */
export function isOwnSubagentAddress(
  to: unknown,
  ownTaskIds: ReadonlySet<string>,
  ownAgentNames: ReadonlySet<string>,
): boolean {
  if (typeof to !== 'string' || to.length === 0) return false;
  if (ownTaskIds.has(to) || ownAgentNames.has(to)) return true;
  if (to.length < 6) return false;
  const matches = [...ownTaskIds].filter((id) => id.startsWith(to));
  return matches.length === 1;
}

/**
 * Re-entry attribution (A01 "Re-entry `toolUseId` attribution"): the ONE `taskId` of
 * this run that a gate-admitted `SendMessage` `to` names, or `undefined` when it names
 * none or several. Narrower than `isOwnSubagentAddress`, which decides admission and
 * stays unchanged: a call this returns `undefined` for is still admitted, just never
 * recorded as a pending entry.
 *
 * 1. an exact `task_id` of this run;
 * 2. a spawn name that maps to exactly one `taskId` (a name given to several helpers,
 *    or one whose helper has not sent its `task_started` yet, resolves to none);
 * 3. a prefix of at least 6 characters matching exactly one `task_id`.
 */
export function resolveOwnSubagentTaskId(
  to: unknown,
  ownTaskIds: ReadonlySet<string>,
  ownAgentNames: ReadonlySet<string>,
  taskIdsBySpawnName: ReadonlyMap<string, ReadonlySet<string>>,
): string | undefined {
  if (typeof to !== 'string' || to.length === 0) return undefined;
  if (ownTaskIds.has(to)) return to;
  const named = taskIdsBySpawnName.get(to);
  if (named !== undefined) return named.size === 1 ? [...named][0] : undefined;
  // A name admitted at spawn whose helper has not started (or never will): it names a
  // helper, but not yet a `taskId`, so it is not read as a prefix either.
  if (ownAgentNames.has(to)) return undefined;
  if (to.length < 6) return undefined;
  const matches = [...ownTaskIds].filter((id) => id.startsWith(to));
  return matches.length === 1 ? matches[0] : undefined;
}

/** A gate-admitted `SendMessage` to one helper, awaiting the cycle it causes. */
export interface PendingSubagentSend {
  readonly callId: string;
  readonly text: string;
}

/**
 * Re-entry attribution (A01 "Re-entry `toolUseId` attribution", M06 boundary rule):
 * the `toolUseId` to EMIT on a resumed `subagent_started`, and the task's pending list
 * after it. `raw` is the SDK's `task_started.tool_use_id`, `spawnToolUseId` the id of
 * the task's first `subagent_started`, `pending` its gate-recorded sends in send order.
 *
 * - `raw` is a pending entry's `callId` (the helper had settled before the message):
 *   emit `raw`; drop that entry and every older one.
 * - `raw` is the spawn id (the SDK queued the message for a running helper): emit the
 *   `callId` of the OLDEST entry whose `text` is exactly `prompt` (no trimming, no
 *   whitespace or case normalization); drop it and every older one. No such entry, or
 *   no string `prompt` → emit the spawn id, list unchanged (M06's not-attributed case).
 * - any other `raw` (a call never recorded): emit `raw`, list unchanged.
 *
 * Only the emitted id changes; callers keep routing on `raw`.
 */
export function attributeResumedSubagentToolUseId(
  raw: string,
  prompt: unknown,
  spawnToolUseId: string | undefined,
  pending: readonly PendingSubagentSend[],
): { toolUseId: string; pending: readonly PendingSubagentSend[] } {
  const byCallId = raw ? pending.findIndex((p) => p.callId === raw) : -1;
  if (byCallId !== -1) return { toolUseId: raw, pending: pending.slice(byCallId + 1) };
  if (spawnToolUseId !== undefined && raw === spawnToolUseId) {
    const byText = typeof prompt === 'string' ? pending.findIndex((p) => p.text === prompt) : -1;
    if (byText === -1) return { toolUseId: spawnToolUseId, pending };
    return { toolUseId: pending[byText].callId, pending: pending.slice(byText + 1) };
  }
  return { toolUseId: raw, pending };
}

/**
 * The `subagentsExclusive` predicate of the unconditional `PreToolUse` hook (M06/A01):
 * the deny reason for an `Agent`/`Task` call whose `subagent_type` does not name a
 * definition in `subagents` exactly, or `undefined` when the call may proceed. An
 * omitted type and every SDK built-in type are refused; the match is exact (no case
 * folding, no trimming). Only consulted when the run set `subagentsExclusive: true`.
 */
export function subagentsExclusiveDenial(
  toolInput: Record<string, unknown> | undefined,
  definitionNames: ReadonlySet<string>,
): string | undefined {
  const type = toolInput?.subagent_type;
  if (typeof type === 'string' && definitionNames.has(type)) return undefined;
  const allowed = [...definitionNames].map((n) => JSON.stringify(n)).join(', ');
  const named =
    typeof type === 'string' ? `subagent_type ${JSON.stringify(type)}` : 'a call with no subagent_type';
  return (
    `Refused: this run may only start its own defined agent types (subagentsExclusive), and ${named} ` +
    `is not one of them. Call the Agent tool again with subagent_type set exactly to one of: ${allowed}.`
  );
}

/**
 * `timeout` (seconds) of the `PreToolUse` entry that carries the `AskUserQuestion`
 * bridge predicate (A01 — User input; L7 fact 4).
 *
 * Verified 2026-12-17 against CLI 2.1.280 / SDK 0.3.280 (read from the CLI binary,
 * not observed live — a live check runs longer than 10 minutes): every hook callback
 * runs under the engine's own timeout, `matcher.timeout ? matcher.timeout * 1000 :
 * 600000` — the field is in seconds, the CLI converts it to milliseconds, and the
 * default is 600 000 ms (10 minutes). On expiry the CLI reports `PreToolUse hook
 * timed out (per-hook abort)`, the turn stops and the model receives no answer, so a
 * human slower than 10 minutes would lose the turn. Node clamps a timer above
 * 2^31−1 ms to 1 ms, so the largest usable value is `floor((2^31−1) / 1000)` =
 * 2147483 s (about 24.8 days). Not visible in the SDK's type surface: re-check on
 * every pin bump.
 *
 * Re-read 2026-12-28 against CLI 2.1.358 / SDK 0.3.358 (binary
 * `node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude`): the string
 * `PreToolUse hook timed out (per-hook abort)` is still in the binary, next to the
 * `tengu_sdk_hook_callback_timeout` event name. The formula itself can no longer be
 * read: this CLI ships as a Bun `@bytecode` build, so the code is not in the binary
 * as text, and no form of `timeout * 1000 : 600000` / `6e5` appears. Nothing in the
 * binary shows the formula changed, so the value stays; the formula is confirmed only
 * at 2.1.280 and is pending verification at 2.1.358. Facts 1–3 (the `isEnabled` gate,
 * the `dontAsk` order, `bypassPermissions` consulting `canUseTool`) are pending live
 * verification at this pin.
 */
export const ASK_USER_QUESTION_HOOK_TIMEOUT_S = Math.floor((2 ** 31 - 1) / 1000);

/**
 * The `questions` of an `AskUserQuestion` tool input, read defensively into the
 * unified `UserInputQuestion` shape, as the `PreToolUse` bridge predicate puts it
 * into the `UserInputRequest`.
 */
export function askUserQuestionQuestions(input: Record<string, unknown> | undefined): UserInputQuestion[] {
  const rawQuestions = Array.isArray(input?.questions) ? (input.questions as Record<string, unknown>[]) : [];
  return rawQuestions.map((q) => ({
    question: (q.question as string) ?? '',
    header: q.header as string | undefined,
    options: Array.isArray(q.options)
      ? (q.options as Record<string, unknown>[]).map((o) => ({
          label: (o.label as string) ?? '',
          description: o.description as string | undefined,
        }))
      : undefined,
    multiSelect: q.multiSelect as boolean | undefined,
  }));
}

/**
 * The text the model receives as the effective outcome of a bridged
 * `AskUserQuestion`: the human's answer, or the decline / cancel. The bridge is the
 * unconditional `PreToolUse` hook's predicate, and a hook deny cannot carry a
 * synthetic tool_result, so the answer rides the hook's `permissionDecisionReason`.
 * The `USER_ANSWER:` strings are the existing contract with the model.
 */
export function formatUserAnswer(questions: readonly UserInputQuestion[], res: UserInputResponse): string {
  if (res.action === 'accept' && res.answers) {
    const formatted = questions
      .map((q, i) => {
        const answer = (res.answers?.[i] ?? []).join(', ');
        return `- ${q.question} → ${answer}`;
      })
      .join('\n');
    return `USER_ANSWER: The user responded to AskUserQuestion:\n${formatted}`;
  }
  return `USER_ANSWER: The user declined to answer (action=${res.action}).`;
}

// --- Debug logging ---

// Mirrors the codex pattern (src/adapters/codex.ts:debugUsage). Enable with:
//   AGENT_ADAPTERS_DEBUG_USAGE=1            ← any architecture
//   DEBUG=agent-adapters:claude-code        ← debug-style namespace
// Logs go to stderr so they don't pollute stdout streams.
function debugUsage(): boolean {
  const flag = process.env.AGENT_ADAPTERS_DEBUG_USAGE;
  if (flag && flag !== '0' && flag.toLowerCase() !== 'false') return true;
  const debug = process.env.DEBUG;
  if (debug && /(^|,)agent-adapters(:|,|$)|agent-adapters:claude-code/.test(debug)) return true;
  return false;
}

// --- Normalization helpers ---

/**
 * @internal Exported for unit tests.
 *
 * One SDK usage object (a `result`'s per-turn sum or one call's `message.usage`) as
 * `UsageStats`: `inputTokens` = input + cache read + cache creation; the cache fields
 * are only a breakdown of it, present when the SDK reports them. A non-object gives
 * `undefined`.
 */
export function normalizeClaudeUsage(raw: unknown): UsageStats | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const apiInputTokens = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
  const outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  const cacheReadInputTokens = typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : undefined;
  const cacheCreationInputTokens = typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : undefined;
  // Anthropic API exposes input_tokens, cache_read_input_tokens, and
  // cache_creation_input_tokens as three additive buckets. The unified
  // UsageStats follows OpenAI convention (see src/types.ts UsageStats JSDoc):
  // inputTokens = total posted to LLM on this turn, with cache fields as
  // SUBSETS (not separate). Roll the three buckets into a single inputTokens
  // so contextSize, the documented fresh formula, and cross-adapter
  // aggregation work uniformly. Cache fields are preserved for visibility.
  const inputTokens = apiInputTokens + (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0);
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
  };
}

/**
 * A `user` frame the engine produced for compaction rather than a turn of the
 * conversation: the synthetic compaction-summary message (`isSynthetic: true`) or
 * the replay of a local command's output (`isReplay: true`, e.g. `/compact`'s
 * stdout). Read defensively from the frame record — the flags are not in every
 * SDK typing. Such a frame never enters `result.rawMessages` and emits no event,
 * whatever its content form (M01 `result` payload invariants, A01 Event mapping).
 *
 * @internal Exported for unit tests.
 */
export function isCompactionUserFrame(frame: Record<string, unknown>): boolean {
  return frame.isSynthetic === true || frame.isReplay === true;
}

/**
 * The plain text of a synthetic `user` frame (`isSynthetic: true`), for the
 * compaction `summary` fallback. Its `message.content` is a string after a manual
 * compaction and an array of text blocks after an automatic one; both are read.
 * Returns `undefined` for a frame that is not synthetic or carries no text. The
 * engine's preamble/footer and any transcript path are NOT stripped here — that
 * belongs to the compaction mapping that consumes this text.
 *
 * @internal Exported for unit tests.
 */
export function syntheticUserFrameText(frame: Record<string, unknown>): string | undefined {
  if (frame.isSynthetic !== true) return undefined;
  const message = frame.message as Record<string, unknown> | undefined;
  const content = message?.content;
  if (typeof content === 'string') return content.length > 0 ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object') {
      const b = block as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    } else if (typeof block === 'string') {
      parts.push(block);
    }
  }
  const text = parts.join('\n');
  return text.length > 0 ? text : undefined;
}

/**
 * A `compact_boundary` the adapter holds back until its `summary` is known (A01
 * Event mapping, owner's decision: the summary may arrive after the boundary, from
 * the `PostCompact` hook or from the synthetic `user` frame). `index` is the
 * 1-based ordinal of the boundary within the run, which pairs a late hook with the
 * compaction it belongs to.
 */
interface PendingCompact {
  index: number;
  trigger: 'manual' | 'auto';
  preTokens: number;
  postTokens?: number;
  durationMs?: number;
  /** Cleaned summary from the `PostCompact` hook — the preferred source. */
  hookSummary?: string;
  /** Cleaned summary from the synthetic `user` frame — the fallback. */
  syntheticSummary?: string;
}

/** A finite, non-negative number, or `undefined` — never an invented value. */
function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The metadata fields of a `compact` event, read defensively from a
 * `compact_boundary` frame. The SDK typings require only `trigger` and
 * `pre_tokens`; `postTokens` and `durationMs` are set only when the frame carries
 * them. `preTokens` is required by the contract and is always a number (0 when the
 * frame carries nothing readable).
 *
 * @internal Exported for unit tests.
 */
export function compactFieldsFromBoundary(frame: Record<string, unknown>): {
  trigger: 'manual' | 'auto';
  preTokens: number;
  postTokens?: number;
  durationMs?: number;
} {
  const rawMeta = frame.compact_metadata;
  const meta =
    rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta) ? (rawMeta as Record<string, unknown>) : {};
  const trigger: 'manual' | 'auto' = meta.trigger === 'auto' ? 'auto' : 'manual';
  const preTokens = nonNegativeFinite(meta.pre_tokens) ?? 0;
  const postTokens = nonNegativeFinite(meta.post_tokens);
  const durationMs = nonNegativeFinite(meta.duration_ms);
  return {
    trigger,
    preTokens,
    ...(postTokens !== undefined ? { postTokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/**
 * A local transcript path: anything absolute (or `~`-rooted) under a
 * `.claude/projects/` directory; a path whose file name has the transcript's
 * shape — a session id (UUID) followed by `.jsonl` — wherever the config dir was
 * relocated; and the path that follows "transcript at:". All are removed from a
 * compaction summary (AC: "The summary of a compact event never contains a local
 * transcript path."). Other `.jsonl` paths (project files the user works on) are
 * kept: only the transcript path is removed.
 */
const CLAUDE_PROJECTS_PATH_RE = /[ \t]?(?:[A-Za-z]:)?(?:~|[\\/])[^\s"'`<>()[\]]*?\.claude[\\/]projects[\\/][^\s"'`<>()[\]]*/g;
const SESSION_JSONL_PATH_RE =
  /[ \t]?(?:(?:[A-Za-z]:)?(?:~|[\\/])[^\s"'`<>()[\]]*?)?[\\/][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl\b/gi;
const TRANSCRIPT_AT_PATH_RE = /(\btranscript at:?)[ \t]+(?:[A-Za-z]:)?(?:~|[\\/])[^\s"'`<>()[\]]*/gi;

/**
 * The model's compaction summary, cleaned for the `compact` event's `summary`:
 *
 * - the analysis block (`<analysis>…</analysis>`, or the formatted `Analysis:`
 *   section) and the summary markers (`<summary>` tags, a leading `Summary:`) are
 *   stripped;
 * - the engine's preamble ("This session is being continued…") and footer (the
 *   "read the full transcript at:" line, the "Please continue the conversation…"
 *   instruction) are removed — they appear in the synthetic `user` frame;
 * - every local transcript path is removed.
 *
 * Returns `undefined` when nothing is left: an absent summary means "unknown".
 *
 * @internal Exported for unit tests.
 */
export function cleanCompactSummary(raw: string): string | undefined {
  let s = raw.replace(/\r\n/g, '\n');
  // Engine preamble of the synthetic frame.
  s = s.replace(/^\s*This session is being continued from a previous conversation[^\n]*\n*/i, '');
  // Engine footer: the transcript pointer line and the continuation instruction.
  s = s.replace(/^.*If you need specific details from before compaction.*$/gim, '');
  s = s.replace(/^.*Please continue the conversation from where we left off[\s\S]*$/im, '');
  s = s.replace(/^\s*Recent messages are preserved verbatim\.?\s*$/gim, '');
  // Analysis scaffolding and summary markers.
  s = s.replace(/<analysis>[\s\S]*?<\/analysis>/gi, '');
  const tagged = /<summary>([\s\S]*?)(?:<\/summary>|$)/i.exec(s);
  if (tagged) s = tagged[1];
  s = s.replace(/<\/?(?:analysis|summary)>/gi, '');
  s = s.replace(/^\s*Analysis:\s*\n[\s\S]*?\n\s*Summary:[ \t]*\n?/i, '');
  s = s.replace(/^\s*Summary:[ \t]*\n?/i, '');
  // Local transcript paths, then any pointer sentence the path removal left dangling.
  s = s
    .replace(TRANSCRIPT_AT_PATH_RE, '$1')
    .replace(CLAUDE_PROJECTS_PATH_RE, '')
    .replace(SESSION_JSONL_PATH_RE, '');
  s = s.replace(/^.*\btranscript at:?[ \t]*$/gim, '');
  s = s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > 0 ? s : undefined;
}

/**
 * The cleaned summary a `PostCompact` hook input carries, read defensively
 * (`compact_summary`, or `summary` on a differently shaped SDK). `undefined` when
 * the input carries none.
 *
 * @internal Exported for unit tests.
 */
export function compactSummaryFromHookInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const rec = input as Record<string, unknown>;
  const raw = typeof rec.compact_summary === 'string' ? rec.compact_summary : rec.summary;
  return typeof raw === 'string' ? cleanCompactSummary(raw) : undefined;
}

/**
 * Whether an SDK frame shows that the summary of a held-back `compact` will not
 * arrive any more, so the `compact` must be emitted before this frame's own events:
 * model output, a tool event, the turn's `result`, or the start of another
 * compaction (`status` `compacting` / failed, a further `compact_boundary`).
 * The frames that make up a compaction (the synthetic and replay `user` frames, a
 * re-announced `init`, any other `status`) and the side frames that emit nothing
 * of their own keep it held. The order of the `/compact` frames is not assumed.
 */
function endsCompactionWindow(event: Record<string, unknown>): boolean {
  switch (event.type) {
    case 'stream_event':
    case 'assistant':
    case 'tool_use_summary':
    case 'result':
      return true;
    case 'user':
      return !isCompactionUserFrame(event);
    case 'system':
      if (event.subtype === 'compact_boundary') return true;
      if (event.subtype === 'status') return event.status === 'compacting' || event.compact_result === 'failed';
      return false;
    default:
      return false;
  }
}

/** @internal Exported for unit tests. */
export function normalizeContentBlocks(blocks: unknown[]): ContentBlock[] {
  const result: ContentBlock[] = [];
  for (const block of blocks) {
    const b = block as Record<string, unknown>;
    switch (b.type) {
      case 'text':
        result.push({ type: 'text', text: b.text as string });
        break;
      case 'thinking':
        result.push({ type: 'thinking', text: b.thinking as string });
        break;
      case 'tool_use':
        result.push({
          type: 'toolUse',
          toolUseId: b.id as string,
          toolName: b.name as string,
          input: (b.input as Record<string, unknown>) ?? {},
        });
        break;
      case 'tool_result':
        result.push({
          type: 'toolResult',
          toolUseId: b.tool_use_id as string,
          content: typeof b.content === 'string' ? b.content : JSON.stringify(b.content),
          isError: b.is_error as boolean | undefined,
        });
        break;
    }
  }
  return result;
}

/**
 * @internal Exported for unit tests.
 *
 * `betaMessage.usage` is per-response (non-cumulative) `BetaUsage` from the
 * Anthropic SDK — exposing it here lets consumers see per-turn cache behavior
 * instead of only the session-cumulative totals on the `result` event.
 */
export function normalizeAssistantMessage(msg: SDKMessage & { type: 'assistant' }): NormalizedMessage {
  const betaMessage = msg.message as unknown as Record<string, unknown>;
  const content = Array.isArray(betaMessage.content) ? betaMessage.content : [];
  const usage = normalizeClaudeUsage(betaMessage.usage);
  return {
    role: 'assistant',
    content: normalizeContentBlocks(content),
    timestamp: new Date().toISOString(),
    subagentTaskId: msg.parent_tool_use_id ?? undefined,
    ...(usage ? { usage } : {}),
    native: msg,
  };
}

/**
 * @internal Exported for unit tests.
 * Convert a raw TodoWrite `{ todos: [...] }` input payload into the unified
 * {@link TodoItem}[] representation. TodoWrite does not expose stable IDs,
 * so the array index is used — sufficient because every TodoWrite call
 * replaces the full list.
 */
export function todoItemsFromTodoWriteInput(input: Record<string, unknown>): TodoItem[] {
  const raw = (readTaskItemArray(input.todos) ?? []) as Record<string, unknown>[];
  return raw.map((t, idx) => ({
    id: String(idx),
    content: typeof t.content === 'string' ? t.content : '',
    ...(typeof t.activeForm === 'string' ? { activeForm: t.activeForm } : {}),
    status: (typeof t.status === 'string' ? t.status : 'pending') as TodoItem['status'],
  }));
}

/**
 * The keys a task write may carry its status under, most-canonical first.
 *
 * Only `status` is declared by the SDK (`TaskUpdateInput`, `sdk-tools.d.ts:2821`
 * on 0.3.358). The other two are the MODEL's spellings, and they are legitimate
 * here for one specific reason, which is the invariant this whole gate rests on:
 *
 *   THE MERGE GATE READS THE RAW STREAM INPUT.
 *
 * Claude Code repairs close-but-incorrect key names before it executes a tool —
 * mapping `id`/`task_id` to `taskId`, `active_form` to `activeForm` — but that
 * repair is NEVER written back into the stream we normalize. So the declared SDK
 * schema is a LOWER BOUND on what arrives here, not the contract, and reading
 * these fields defensively is what the SDK docs explicitly tell integrators to do
 * (`agent-sdk/todo-tracking`).
 *
 * Narrowing this list to "what the types say" is exactly the regression that
 * silently killed task tracking for two months (commit `f4107ee`, 2026-07-14):
 * `{"taskId":"4","state":"in_progress"}` was observed live and dropped on the
 * floor. Do not re-narrow it (M16).
 */
const TASK_STATUS_KEYS = ['status', 'state', 'task_status'] as const;

function readTaskStatus(input: Record<string, unknown>): string | undefined {
  for (const key of TASK_STATUS_KEYS) {
    const value = input[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/** `TodoItem.priority` is a closed set; anything else is dropped rather than widened. */
function readTodoPriority(value: unknown): TodoItem['priority'] | undefined {
  return value === 'low' || value === 'medium' || value === 'high' ? value : undefined;
}

/**
 * A batch `TaskCreate` carries N items under `tasks` instead of one item in
 * `subject`/`description` — and `tasks` arrives as a JSON *string*, not an array:
 *
 *   { "tasks": "[{\"content\":\"…\",\"status\":\"pending\",\"priority\":\"high\"}]" }
 *
 * Parsed defensively: malformed JSON, a non-array result, or a non-object item
 * must never throw out of the stream handler. An unparseable batch falls through
 * to the caller's warning path rather than crashing the run (M16).
 */
/**
 * An item list the model may have sent either as a real array or as a STRINGIFIED
 * JSON array — the same raw-stream failure mode {@link TASK_STATUS_KEYS} documents,
 * observed on `TaskCreate({ tasks })` and equally possible on `TodoWrite({ todos })`.
 * Never throws: a malformed string is "no list", not a broken stream.
 */
function readTaskItemArray(raw: unknown): unknown[] | undefined {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readBatchTasks(input: Record<string, unknown>): unknown[] | undefined {
  return readTaskItemArray(input.tasks);
}

/**
 * @internal Exported for unit tests.
 * The snapshot id for item `index` of a batch `TaskCreate`.
 *
 * A batch create has no per-item identifier of its own, so the id is synthesized
 * from the call that produced it. Keying on the bare index instead ("0", "1", as
 * legacy `TodoWrite` does) would make a second batch overwrite the first batch's
 * items — the CRUD family accumulates per-item, only `TodoWrite` replaces
 * wholesale (M16).
 */
/**
 * The snapshot id a per-item task write lands on. An engine-assigned id resolves
 * back to the create that produced it; an id we have never seen assigned is used
 * as-is (it may name a task from an earlier turn, which this snapshot cannot have);
 * a create that names no id at all is keyed by its `tool_use` id.
 *
 * Shared with the call site on purpose: the positional-fallback queue holds snapshot
 * ITEM ids, and an entry that is not the id the merge actually used would alias a
 * later update onto nothing (M16).
 */
export function resolveTaskItemId(
  toolUseId: string,
  input: Record<string, unknown>,
  serverIdAliases?: ReadonlyMap<string, string>,
): string {
  const explicitId =
    typeof input.taskId === 'string' ? input.taskId : typeof input.id === 'string' ? input.id : undefined;
  return (explicitId ? serverIdAliases?.get(explicitId) : undefined) ?? explicitId ?? toolUseId;
}

export function batchTaskItemId(toolUseId: string, index: number): string {
  return `${toolUseId}#${index}`;
}

/**
 * @internal Exported for unit tests.
 * Upsert a single task-tracking CRUD call (TaskCreate/TaskGet/TaskUpdate/
 * TaskList) into the running snapshot. Field names follow the real tool
 * schema (`@anthropic-ai/claude-agent-sdk`'s `sdk-tools.d.ts`):
 * `TaskCreateInput`/`TaskUpdateInput` use `subject`/`description`, and
 * `TaskUpdateInput`/`TaskGetInput` key on `taskId` — never `id`, and
 * `TaskCreateInput` carries no identifier at all: the engine assigns one and
 * reports it in the create's `tool_result` (`"Task #1 created successfully:
 * <subject>"`), which a later `TaskUpdate({ taskId: '1' })` then keys on. A
 * created item is keyed by its `toolUseId`, so the caller passes
 * `serverIdAliases` — assigned id → the snapshot id of the item that create
 * produced — and an update reconciles with the item it belongs to. Without that
 * alias the update would append a second, content-less item and the real one
 * would never change status (M16).
 *
 * That schema is a lower bound, not the contract: this reads the RAW STREAM
 * input, so both the identifier (`taskId ?? id`) and the status
 * ({@link TASK_STATUS_KEYS}) are resolved through alias lists. The two are
 * deliberately symmetric — do not "unify" them by narrowing either side.
 *
 * Two shapes merge here:
 *  - per-item: `subject`/`description`/`activeForm`/<status> on the input itself;
 *  - batch:    N items under `tasks` (see {@link readBatchTasks}), in the
 *    `TodoWrite` item vocabulary — `content`, not `subject`.
 * A batch that yields at least one usable item wins; otherwise the per-item path
 * still runs, so a malformed `tasks` alongside a usable `subject` is not lost.
 *
 * Returns `undefined` (no merge) when the call carries no writable field —
 * `TaskGet`'s `{ taskId }` and `TaskList`'s `{}` inputs never do. The caller
 * must then leave the `toolUse`/`tool_result` untouched: the real answer for
 * those two read verbs lives entirely in the `tool_result` payload (e.g.
 * `TaskListOutput.tasks`), which this function does not have access to and
 * this adapter does not parse — suppressing it here would silently discard
 * the only place that data exists. For the two WRITE verbs, `undefined` means
 * lost state instead, and the caller reports it as a `warning`.
 */
export function mergeTaskToolInputIntoSnapshot(
  snapshot: TodoItem[],
  toolUseId: string,
  input: Record<string, unknown>,
  serverIdAliases?: ReadonlyMap<string, string>,
): TodoItem[] | undefined {
  const explicitId =
    typeof input.taskId === 'string' ? input.taskId : typeof input.id === 'string' ? input.id : undefined;

  // A batch is a CREATE shape: N brand-new items, no identifier of its own. An
  // input that names a task it is updating is not one, however its items are
  // spelled — appending `<toolUseId>#0` there would silently strand the update
  // instead of applying it, so that falls to the per-item path (and, when that
  // merges nothing, to the caller's warning) rather than to a wrong merge.
  const batch = explicitId === undefined ? readBatchTasks(input) : undefined;
  if (batch !== undefined) {
    const next = snapshot.slice();
    let mergedCount = 0;
    batch.forEach((rawItem, index) => {
      if (typeof rawItem !== 'object' || rawItem === null) return;
      const item = rawItem as Record<string, unknown>;
      // The batch speaks the TodoWrite item vocabulary (`content`); `subject` is
      // accepted too, since the two vocabularies are otherwise interchangeable.
      const content =
        typeof item.content === 'string'
          ? item.content
          : typeof item.subject === 'string'
            ? item.subject
            : undefined;
      if (content === undefined) return;

      const id = batchTaskItemId(toolUseId, index);
      const at = next.findIndex((existingItem) => existingItem.id === id);
      const existing = at >= 0 ? next[at] : undefined;
      const status = readTaskStatus(item);
      const priority = readTodoPriority(item.priority);
      const merged: TodoItem = {
        id,
        content,
        ...(typeof item.activeForm === 'string'
          ? { activeForm: item.activeForm }
          : existing?.activeForm !== undefined
            ? { activeForm: existing.activeForm }
            : {}),
        status: (status ?? existing?.status ?? 'pending') as TodoItem['status'],
        ...(priority !== undefined
          ? { priority }
          : existing?.priority !== undefined
            ? { priority: existing.priority }
            : {}),
      };
      if (at >= 0) next[at] = merged;
      else next.push(merged);
      mergedCount++;
    });
    if (mergedCount > 0) return next;
    // Nothing usable in the batch — fall through to the per-item path below,
    // and to the caller's warning if that yields nothing either.
  }

  const status = readTaskStatus(input);
  const hasWritableField =
    typeof input.subject === 'string' ||
    typeof input.description === 'string' ||
    typeof input.activeForm === 'string' ||
    status !== undefined;
  if (!hasWritableField) return undefined;

  const id = resolveTaskItemId(toolUseId, input, serverIdAliases);

  const next = snapshot.slice();
  const idx = next.findIndex((item) => item.id === id);
  const existing = idx >= 0 ? next[idx] : undefined;
  const content =
    typeof input.description === 'string'
      ? input.description
      : typeof input.subject === 'string'
        ? input.subject
        : (existing?.content ?? '');
  const inputPriority = readTodoPriority(input.priority);
  const merged: TodoItem = {
    id,
    content,
    ...(typeof input.activeForm === 'string'
      ? { activeForm: input.activeForm }
      : existing?.activeForm !== undefined
        ? { activeForm: existing.activeForm }
        : {}),
    status: (status ?? existing?.status ?? 'pending') as TodoItem['status'],
    ...(inputPriority !== undefined
      ? { priority: inputPriority }
      : existing?.priority !== undefined
        ? { priority: existing.priority }
        : {}),
  };
  if (idx >= 0) next[idx] = merged;
  else next.push(merged);
  return next;
}

/** The keys a structured `TaskCreate` tool_result may report an assigned id under. */
const ASSIGNED_TASK_ID_KEYS = ['taskId', 'task_id', 'id'] as const;

/**
 * Phrasings the engine has been seen to announce an assigned id with. Shared by
 * the single-id and batch extractors so a newly tolerated phrasing benefits both.
 */
const ASSIGNED_TASK_ID_PATTERNS = [
  // "Task #1 created successfully: <subject>" — verbatim on 0.3.153 and 0.3.210.
  /task\s*#\s*([\w.-]+)\s+created/i,
  // "Created task 1: <subject>" / "Created task #1"
  /created\s+task\s*#?\s*([\w.-]+)/i,
  // "Task 1 created" — the same sentence without the hash.
  /task\s+([\w.-]+)\s+created/i,
  // "task_id: 1" / "taskId=1" anywhere in the blob.
  /task[_\s]?id["'\s]*[:=]["'\s]*([\w.-]+)/i,
];

/**
 * Guard against capturing a word out of the surrounding sentence — "task was
 * created" would otherwise yield "was". Real ids are numeric ("1") or long
 * opaque handles; an English word is neither.
 */
function looksLikeAssignedId(candidate: string): boolean {
  return /\d/.test(candidate) || candidate.length >= 8;
}

function safeParseJsonValue(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/**
 * @internal Exported for unit tests.
 * Recover the id the engine assigned to a freshly created task from its `TaskCreate`
 * tool_result. Every later `TaskUpdate` keys on that id, so losing it makes the
 * update append a second, blank-titled item while the real one never changes status
 * (M16).
 *
 * This reads ENGLISH PROSE out of an unstructured payload, which is a poor contract:
 * a reworded CLI string reinstates the bug silently. It is mitigated two ways —
 * several phrasings are accepted rather than one, and the caller has a positional
 * fallback for when none match — but the right fix is upstream, in a structured
 * tool_result. Recorded as such in M16.
 *
 * A JSON payload is preferred when present, since that needs no guessing at all.
 */
export function extractAssignedTaskId(content: string): string | undefined {
  const structured = safeParseJson(content);
  for (const key of ASSIGNED_TASK_ID_KEYS) {
    const v = structured?.[key];
    if (typeof v === 'string' && v.length > 0) return v;
    if (typeof v === 'number') return String(v);
  }

  for (const re of ASSIGNED_TASK_ID_PATTERNS) {
    const candidate = re.exec(content)?.[1];
    if (candidate && looksLikeAssignedId(candidate)) return candidate;
  }
  return undefined;
}

/**
 * @internal Exported for unit tests.
 * The ordered ids a BATCH `TaskCreate` tool_result announces — the plural sibling
 * of {@link extractAssignedTaskId}.
 *
 * A batch creates N tasks in one call, so its result names N ids, and the caller
 * maps them positionally onto the N items the batch merged
 * ({@link batchTaskItemId}). Without that, every later `TaskUpdate` keyed on an
 * announced id appends a blank stub instead of advancing the real item — the M16
 * bug, in its batch flavour.
 *
 * The single-create fallback ("exactly one create unreconciled, so the two must
 * be the same task") cannot rescue this case: a batch leaves N creates
 * unreconciled at once, which is ambiguous by construction. Recovering the ids
 * from the result is therefore the only path that works, so this accepts both
 * plausible shapes rather than betting on one:
 *
 *  - structured — a JSON array of ids, of objects carrying an id key, or an
 *    object with such an array under `tasks`;
 *  - prose — every match of {@link ASSIGNED_TASK_ID_PATTERNS} across the whole
 *    payload, ordered by where it appears in the text rather than by which
 *    pattern found it, so "Task #1 created… Task #2 created…" stays in order.
 *
 * Ids are de-duplicated: the prose patterns overlap by design (three of them can
 * match one sentence), and one task must not consume two slots. Returns `[]`
 * rather than a guess when nothing matches — the caller then leaves the batch
 * unaliased instead of corrupting real items with a wrong one.
 */
export function extractAssignedTaskIds(content: string): string[] {
  const ids: string[] = [];
  const push = (value: unknown): void => {
    const id = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined;
    if (id !== undefined && id.length > 0 && !ids.includes(id)) ids.push(id);
  };

  const structured = safeParseJsonValue(content);
  const record =
    typeof structured === 'object' && structured !== null && !Array.isArray(structured)
      ? (structured as Record<string, unknown>)
      : undefined;
  const collection = Array.isArray(structured)
    ? structured
    : Array.isArray(record?.tasks)
      ? (record.tasks as unknown[])
      : undefined;

  if (collection !== undefined) {
    for (const entry of collection) {
      if (typeof entry === 'string' || typeof entry === 'number') {
        push(entry);
        continue;
      }
      if (typeof entry === 'object' && entry !== null) {
        const item = entry as Record<string, unknown>;
        for (const key of ASSIGNED_TASK_ID_KEYS) {
          if (item[key] !== undefined) {
            push(item[key]);
            break;
          }
        }
      }
    }
    if (ids.length > 0) return ids;
  } else if (record !== undefined) {
    // A single structured id still answers a one-item batch.
    for (const key of ASSIGNED_TASK_ID_KEYS) {
      if (record[key] !== undefined) {
        push(record[key]);
        break;
      }
    }
    if (ids.length > 0) return ids;
  }

  const found: Array<{ at: number; id: string }> = [];
  for (const re of ASSIGNED_TASK_ID_PATTERNS) {
    const all = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const match of content.matchAll(all)) {
      const candidate = match[1];
      if (candidate && looksLikeAssignedId(candidate)) found.push({ at: match.index ?? 0, id: candidate });
    }
  }
  found.sort((a, b) => a.at - b.at);
  for (const entry of found) push(entry.id);
  return ids;
}

function safeParseJson(s: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(s);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

// --- Streaming input channel ---

/**
 * Manually-driven `AsyncIterable<SDKUserMessage>` handed to `query()` in
 * streaming-input mode. The SDK pulls from it at turn boundaries; the adapter
 * pushes into it via `pushMessage()`. Closing it ends the conversation (the
 * SDK's next pull resolves `done`).
 */
interface InputChannel {
  iterable: AsyncIterable<SDKUserMessage>;
  /** Enqueue a message for the next SDK pull (no-op once closed). */
  enqueue(msg: SDKUserMessage): void;
  /** Close the channel — the SDK's next pull resolves `done`. */
  close(): void;
  /** True once `close()` has been called. */
  readonly closed: boolean;
  /** True if buffered messages are waiting to be pulled by the SDK. */
  hasPending(): boolean;
}

function buildUserMessage(content: string | unknown[]): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
  } as SDKUserMessage;
}

/** Build a validated Anthropic base64 image block. */
function base64ImageBlock(mediaType: string, data: string): unknown {
  assertAnthropicMediaType(mediaType);
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
}

/**
 * Resolve `params.images` into Anthropic image content blocks. `file` sources are
 * read and inlined as base64 (the SDK accepts base64 + url, not local paths); all
 * base64 media types are validated against Anthropic's accepted set. Returns the
 * blocks to splice after the text block — never touches disk.
 */
export async function buildClaudeImageBlocks(images: ImageInput[]): Promise<unknown[]> {
  const blocks: unknown[] = [];
  for (const img of images) {
    if (img.type === 'base64') {
      blocks.push(base64ImageBlock(img.mediaType, img.data));
    } else if (img.type === 'url') {
      blocks.push({ type: 'image', source: { type: 'url', url: img.url } });
    } else {
      const { mediaType, data } = await readImageAsBase64(img.path, img.mediaType);
      blocks.push(base64ImageBlock(mediaType, data));
    }
  }
  return blocks;
}

/**
 * Synchronous twin of {@link buildClaudeImageBlocks}, used by the mid-turn push
 * path ({@link ClaudeCodeAdapter.pushMessage} returns a plain boolean and cannot
 * await). `file` sources are read with `readFileSync`; base64/url need no I/O.
 * Throws on an unsupported media type or unreadable file — the caller surfaces it.
 */
export function buildClaudeImageBlocksSync(images: ImageInput[]): unknown[] {
  const blocks: unknown[] = [];
  for (const img of images) {
    if (img.type === 'base64') {
      blocks.push(base64ImageBlock(img.mediaType, img.data));
    } else if (img.type === 'url') {
      blocks.push({ type: 'image', source: { type: 'url', url: img.url } });
    } else {
      const { mediaType, data } = readImageAsBase64Sync(img.path, img.mediaType);
      blocks.push(base64ImageBlock(mediaType, data));
    }
  }
  return blocks;
}

function createInputChannel(seed: SDKUserMessage): InputChannel {
  const queue: SDKUserMessage[] = [seed];
  let resolveNext: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  let closed = false;

  const iterable: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<SDKUserMessage>> {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift()!, done: false });
          }
          if (closed) {
            return Promise.resolve({ value: undefined as never, done: true });
          }
          return new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
            resolveNext = resolve;
          });
        },
      };
    },
  };

  return {
    iterable,
    enqueue(msg) {
      if (closed) return;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: msg, done: false });
      } else {
        queue.push(msg);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: undefined as never, done: true });
      }
    },
    get closed() {
      return closed;
    },
    hasPending() {
      return queue.length > 0;
    },
  };
}

/**
 * Read a millisecond knob off `architectureConfig`. Three outcomes, and the
 * distinction between the last two is the point:
 *
 *  - a finite number above zero → that value;
 *  - `null` or `Infinity` → `null`, the DISARM SENTINEL. An explicit, unambiguous
 *    "I do not want this bound"; the run is then bounded by `timeoutMs`/`abort()`
 *    alone. Consumers had no way to say this before — every non-positive value was
 *    read as a mistake — which left them no escape hatch from a bound that could
 *    end their run;
 *  - anything else (`0`, a negative, a string) → the measured default. Those really
 *    are mistakes, and silently degrading a bound to "no protection" on a typo is
 *    worse than ignoring the typo.
 */
function msOption(raw: unknown, fallback: number): number | null {
  if (raw === null || raw === Number.POSITIVE_INFINITY) return null;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

// --- Background tasks (M17) ---
//
// The task registry, the `result.backgroundTasks` projection and the bounded
// control-channel hold live in `./claude-code.background-hold.js` — a self-contained
// state machine rather than a step of the run. Re-exported here because this module
// is the adapter's public face and the two bounds are part of its documented surface.
export {
  BACKGROUND_WAKEUP_GRACE_MS,
  MAX_BACKGROUND_HOLD_MS,
  classifyTaskType,
  createTaskRegistry,
  createBackgroundHold,
  projectBackgroundTasks,
  suppressedBackgroundTaskTypes,
} from './claude-code.background-hold.js';
export type { TaskKind, TaskRegistry, BackgroundHold, HoldExpiry } from './claude-code.background-hold.js';

// --- Adapter ---

/** Idle-clock key held while the M17 hold is parked on the engine's wake-up. */
const HOLD_IDLE_KEY = 'hold';

/**
 * Everything about ONE `execute()` that a later `abort()`/`pushMessage()` has to be
 * able to reach.
 *
 * It used to be four fields on the adapter, each overwritten by the next
 * `execute()`. Two concurrent runs on one adapter therefore clobbered each other:
 * the second run's `AbortController` replaced the first's, so `abort()` could only
 * ever reach the most recent one and the earlier run became unstoppable — its CLI
 * subprocess included. Making the state per-run means `abort()` can address every
 * live run rather than "whichever started last".
 */
interface RunContext {
  abortController: AbortController;
  /** Streaming-input push handler — set when `streamingInput` is on. */
  pushHandler: ((text: string, images?: ImageInput[]) => boolean) | null;
  /** Closes this run's input channel. */
  closeInputChannel: (() => void) | null;
  /** Live SDK query handle. Drives cooperative teardown. */
  activeQuery: Query | null;
  /** SDK-type MCP server instances this run holds a claim on (see src/mcp.ts). */
  claimedMcpInstances: readonly object[];
  /** The M01 idle clock. A no-op until `runSession` arms it; fed every yielded event. */
  idleClock: IdleClock;
  /** Set when the idle clock expired — carried so every exit reports the same reason. */
  idleExpired: boolean;
  /** The per-unit caps (`toolCallTimeoutMs`, `subagentTimeoutMs`). A no-op until armed. */
  caps: RunCaps;
  /** Set when a per-unit cap expired — carried so every exit reports the same reason. */
  capExpired: CapExpiry | null;
}

export class ClaudeCodeAdapter implements RuntimeAdapter {
  architecture = 'claude-code' as const;
  /** Every `execute()` currently in flight on this adapter instance. */
  private readonly runs = new Set<RunContext>();
  /** The most recently started run — the one `pushMessage()` addresses. */
  private latestRun: RunContext | null = null;
  /** Populated by factory when a provider is configured. */
  _providerConfig?: Record<string, unknown>;
  /**
   * Whether the unconditional `PreToolUse` hook is authoritative over
   * `bypassPermissions` and `autoApproveTools` at the pinned SDK — see
   * {@link CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE}, whose value is the
   * default here (A01 Tool gating, M06 L2; verified by `sdk-surface-probe` leg 6).
   * When `false`, a run with `subagentsExclusive: true` is refused before dispatch.
   */
  subagentsExclusiveHookAuthoritative: boolean = CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE;

  /**
   * Stop every run this adapter has in flight. The signature names no run, and a
   * silently-unstoppable run is the worse failure of the two readings, so it stops
   * all of them rather than guessing which one the caller meant.
   */
  abort(): void {
    for (const run of [...this.runs]) {
      this.interruptRun(run);
      run.abortController.abort();
      run.closeInputChannel?.();
    }
  }

  /**
   * Ask the engine to stop the current turn cooperatively, so the CLI unwinds
   * its own turn instead of dying mid-write when the transport goes. Reachable
   * on *every* run: the SDK refuses `interrupt()` unless the prompt is an input
   * channel, and since M11 the adapter drives all runs through one.
   *
   * Deliberately fire-and-forget. It is a control-protocol round-trip over the
   * very stdin the next two teardown lines close, so it can easily outlive its
   * own transport and never settle. The termination guarantee (M13) therefore
   * rests on the abort controller and on settling outstanding user-input
   * requests with `cancel` — never on this call. Awaiting it here would hand a
   * hang to the one path whose job is to end one.
   */
  private interruptRun(run: RunContext): void {
    try {
      void run.activeQuery?.interrupt().catch(() => {});
    } catch {
      // A query already past its final turn rejects synchronously — nothing left to stop.
    }
  }

  /**
   * Drop a finished run so a later `abort()` cannot reach into it. Also detaches its
   * push handler, so a `pushMessage()` arriving after teardown returns `false`
   * instead of enqueueing into a channel nobody reads.
   */
  private forgetRun(run: RunContext): void {
    run.pushHandler = null;
    run.closeInputChannel = null;
    run.activeQuery = null;
    this.runs.delete(run);
    if (this.latestRun === run) this.latestRun = null;
  }

  /**
   * Push a user message into the live session mid-turn. See
   * {@link RuntimeAdapter.pushMessage}. Returns false when not in
   * streaming-input mode or the channel has closed (turn ended).
   *
   * Addresses the MOST RECENTLY STARTED run. With one run in flight — the shape the
   * contract is written for — that is simply "the run"; with several, the choice has
   * to be made somewhere and the newest is the only one the caller can have just
   * learned about. `abort()` deliberately differs and reaches all of them.
   *
   * Optional `images` are normalized into Anthropic content blocks the same way
   * the initial prompt's images are (synchronously — `file` sources are read with
   * `readFileSync`). Throws (synchronously) on an unsupported media type or
   * unreadable file; that is distinct from the `false` return, which means only
   * that the channel was closed.
   */
  pushMessage(text: string, images?: ImageInput[]): boolean {
    return this.latestRun?.pushHandler?.(text, images) ?? false;
  }

  /**
   * Owns this run's REGISTRATION, and nothing else — the run itself is
   * {@link runSession}.
   *
   * The split exists because `execute()` is a generator, and a consumer that stops
   * iterating early (a `break` on a warning, say) unwinds it with `.return()`. That
   * runs `finally` blocks the generator is currently suspended INSIDE, and nothing
   * else: a yield sitting outside `runSession`'s own try — the peer-SDK version
   * warning, the sandbox-degradation warning — would abandon the run with its
   * `RunContext` still in `this.runs` and its MCP instances still claimed. The claim
   * is process-global, so that leak poisons every LATER run using the same server:
   * each one fails at init with "already connected to another run". Delegating
   * through `yield*` inside a try/finally makes teardown reachable from every
   * suspension point. The releases inside `runSession` stay — they free things at
   * the moment they stop being needed rather than at teardown — and both are
   * idempotent, so running them twice is a no-op.
   */
  async *execute(params: RuntimeExecuteParams): AsyncIterable<UnifiedEvent> {
    // Self-heal a throwing `process.stdin` (Passenger/CageFS fd-0 EEXIST) before
    // anything imports the SDK or touches stdin. No-op when stdin is healthy.
    ensureUsableStdin();

    // Per-run state, so two concurrent execute() calls on one adapter cannot clobber
    // each other's abort handles (see RunContext). Registered here rather than at
    // query() time because every early return between here and there must still be
    // abortable — and must still be deregistered, which `forgetRun` does.
    const run: RunContext = {
      abortController: new AbortController(),
      pushHandler: null,
      closeInputChannel: null,
      activeQuery: null,
      claimedMcpInstances: [],
      idleClock: createIdleClock({ idleMs: undefined, onExpire: () => {} }),
      idleExpired: false,
      caps: NOOP_CAPS,
      capExpired: null,
    };
    this.runs.add(run);
    this.latestRun = run;

    try {
      // Observed BEFORE the yield: a `user_input_request` or `tool_use` makes work
      // outstanding the moment it exists, not when the consumer gets round to it.
      // The clock is stopped while the consumer holds the event. A `result` is not
      // the run's last word here (queued pushes, the M17 hold) — runSession stops
      // the clock itself once it decides the run is winding down.
      for await (const event of this.runSession(params, run)) {
        run.caps.observe(event);
        yield* observeAndYield(run.idleClock, event);
      }
    } finally {
      run.idleClock.dispose();
      run.caps.dispose();
      this.forgetRun(run);
      releaseSdkMcpInstances(run.claimedMcpInstances);
    }
  }

  private async *runSession(params: RuntimeExecuteParams, run: RunContext): AsyncIterable<UnifiedEvent> {
    // Path-scope first (M15): the gate strength the run gets AFTER degradation —
    // `claude_sandbox.enabled` on a host with no OS sandbox resolves `soft` — is
    // what the tool policy below is judged on, because degradation changes the set
    // of hidden groups (M18 rule 4).
    const pathScope = probePathScope('claude-code', params);
    const pathFields: PathScopeField[] = [
      ...(params.allowedPaths?.length ? (['allowedPaths'] as const) : []),
      ...(params.disallowedPaths?.length ? (['disallowedPaths'] as const) : []),
    ];

    // Built-in tool gating (M18) — the pre-dispatch gate. Runs before model
    // resolution and before anything touches the SDK: fail-closed means nothing
    // is dispatched, not that the run is torn down after starting. Delivered as
    // an `error` event, never a throw (M01/M13: the iterator never throws).
    const policyError = checkToolPolicy(this.architecture, params, {
      hookAuthoritative: this.subagentsExclusiveHookAuthoritative,
      pathScope: pathScope.strength,
    });
    if (policyError) {
      this.forgetRun(run);
      yield { type: 'error', error: policyError, phase: 'init' };
      return;
    }
    const { groups: deniedGroups } = resolveDeniedGroups(params);
    const gatingOptions = {
      subagentsExclusive: params.subagentsExclusive === true,
      pathScope: pathScope.strength,
      pathFields,
      ...(params.autoApproveTools !== undefined ? { autoApproveTools: params.autoApproveTools } : {}),
    };
    // Layers 2–3 (M15): the groups path-scope hides at the post-degradation
    // strength — soft: `shell`, `skills`, `orchestration`, `product-files`; hard:
    // `orchestration`, `product-files` (`shell`/`skills` stay visible at hard
    // only because `REPL`/`Skill` count as path-ruled until verified; see
    // CLAUDE_CODE_REACH) — less every group the deny removes, and the identifiers
    // `autoApproveTools` restores. Hiding is NOT a deny: it fires no implication
    // and never reaches `disallowedTools`.
    const hiding = resolvePathScopeHiding(this.architecture, deniedGroups, gatingOptions);
    const hiddenGroups = hiding.hidden.map((h) => h.group);
    // The EFFECTIVE (layer-1) deny set: the resolved groups plus the implied
    // groups, exactly as the probe reports them — `skills` from a `shell` deny,
    // `orchestration` (A01/M18 L2; any of `delegation`, `shell`, `file-read`,
    // `file-write`, `web`, or `subagentsExclusive: true`, takes `Workflow` and
    // `RemoteTrigger` out with it), and `product-files` from a file deny
    // (`file-read`/`file-write`). Read through `probeToolGating`,
    // the same hook that reports `impliedBy` and the hidden groups, so what the
    // probe says and what the run enforces cannot disagree; the hidden groups'
    // records are kept apart, since a group a deny removes is never also hidden.
    // Feeds both the run's policy and, through it, every subagent definition
    // (`subagentToolPolicy` below).
    const effectiveGroups = probeToolGating(this.architecture, deniedGroups, gatingOptions)
      .map((r) => r.group)
      .filter((g) => !hiddenGroups.includes(g));
    // Under any requested path-scope the residual list is always built, with or
    // without a deny; with neither, nothing is built (the SDK default catalogue).
    const toolPolicy = buildClaudeCodeToolPolicy(
      effectiveGroups,
      pathScope.requested ? { hiddenGroups, restored: hiding.restored } : undefined,
    );
    // Background kinds this run cannot start (M17 L2), read off the EFFECTIVE set
    // so the implied `orchestration` counts: `shell` takes 'shell' and 'monitor',
    // `orchestration` takes 'workflow'. Path-scope hiding takes the same kinds,
    // and a restored identifier brings back only the kind it starts (`Bash` →
    // 'shell', `Monitor` → 'monitor', `Workflow` → 'workflow'). A skip, never a
    // warning and never a degradation report.
    const suppressedTaskTypes = suppressedBackgroundTaskTypes(
      effectiveGroups,
      pathScope.requested ? { hiddenGroups, restored: hiding.restored } : undefined,
    );

    // Denying reads or writes while the shell stays live is not a filesystem
    // boundary — say so once, and let the run proceed.
    if (isPorousCombination(deniedGroups)) {
      yield { type: 'warning', message: porousCombinationWarning(this.architecture, deniedGroups) };
    }

    let resolvedModel: string;
    try {
      resolvedModel = resolveModel(this.architecture, params.model);
    } catch (err) {
      this.forgetRun(run);
      yield {
        type: 'error',
        error: err instanceof Error ? err : new AdapterInitError('claude-code', err),
        phase: 'init',
      };
      return;
    }

    // Filesystem path scoping decides this run's permission posture (A01 Path-scope).
    // Under path-scope at EITHER strength we MUST drop `bypassPermissions`: it
    // auto-approves every visible tool, so `permissions.deny` never fires and
    // confinement is impossible. Instead switch to a default-deny `dontAsk` mode
    // whose `permissions.allow` (built in the path-scope block below) carries the
    // `Read(…)`/`Edit(…)` path rules for `cwd ∪ allowedPaths`, one rule per consumer
    // MCP server, and one by-name rule per `none`-class or restored identifier on
    // the residual list (never `AskUserQuestion` — the hook answers it) — at a
    // confirmed hard gate also `Bash`, `Monitor`, `REPL` and `Skill` — so every
    // built-in the model sees is callable. A confirmed HARD gate is that same soft
    // mechanism plus `options.sandbox`, which bounds subprocesses only: the built-in
    // file tools stay bounded by the permission rules. Outside path-scope we keep
    // `bypassPermissions` and write no `permissions.allow`.
    //
    // The subagents THIS run spawned — the only legitimate `SendMessage` targets.
    // Filled on every subagent `task_started` and on every `Agent`/`Task` spawn's
    // `name` (the PreToolUse hook below); read by that hook's outbound predicate.
    const ownTaskIds = new Set<string>();
    const ownAgentNames = new Set<string>();
    // `subagentsExclusive` (M06/A01): the only agent types an `Agent`/`Task` call may
    // name. `null` when the flag is off; the pre-dispatch gate above has already
    // refused a run that sets it with no definitions.
    const exclusiveAgentTypes =
      params.subagentsExclusive === true ? new Set((params.subagents ?? []).map((s) => s.name)) : null;

    const options: Options = {
      abortController: run.abortController,
      model: resolvedModel,
      systemPrompt: params.systemPrompt,
      maxTurns: params.maxTurns,
      // We deliberately do NOT set permissionMode: 'plan' — it would also block
      // consumer-curated MCP tools, which M18 explicitly does not gate. Tool
      // gating rides `tools`/`disallowedTools` instead (see below). The soft
      // path-scope `dontAsk` (either strength) would block them just the same, which
      // is why that branch pre-approves every consumer server with a
      // `mcp__<name>__*` rule.
      permissionMode: pathScope.requested ? 'dontAsk' : 'bypassPermissions',
      ...(pathScope.requested ? {} : { allowDangerouslySkipPermissions: true }),
      cwd: params.cwd ?? process.cwd(),
      includePartialMessages: true,
    };

    // Built-in tool gating (M18) and path-scope hiding (M15). `toolPolicy` is
    // undefined only when nothing is denied AND path-scope is not requested, and
    // `options.tools` is then left unset (the SDK default catalogue). Under any
    // path-scope `options.tools` is the residual list: known built-ins minus the
    // layer-1 denied groups, minus the hidden groups, plus the identifiers
    // `autoApproveTools` restored — so a confirmed hard gate keeps `Bash` and
    // drops `Workflow`, the soft gate (and a hard request degraded to soft) drops
    // `shell`, `skills` and `orchestration`. `options.disallowedTools` is ALWAYS
    // set and carries only the layer-1 deny plus the adapter-suppressed tools —
    // the harness scheduling tools and the unclassified engine tools `McpTaskCheck`,
    // `SavePlugin`, `SendToProject` and `SendToProjectContext` (A01/M13 — see
    // CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS),
    // never a hidden identifier.
    if (toolPolicy) {
      options.tools = toolPolicy.allow;
    }
    options.disallowedTools = effectiveDeny(toolPolicy?.deny);

    // Programmatically-defined subagents → SDK Options.agents (Record<name, AgentDefinition>).
    // The Agent/Task tool stays available under a deny, so defined agents are
    // invocable without further tool wiring. The subagent `model` is passed
    // through verbatim — the SDK resolves aliases ('sonnet'/'opus'/...) — so
    // unified model IDs are NOT re-resolved here.
    //
    // M18 PROPAGATION IS MANDATORY. A subagent does not natively inherit the
    // parent's denies, so without this "deny the shell" would mean "deny the
    // shell until the model delegates". A definition may narrow its own toolset
    // but may never widen past the run's effective policy — the intersection
    // wins, SILENTLY: a definition naming a tool from a denied group is not an
    // error and does not fail the run, including definitions authored before
    // tool gating existed.
    if (params.subagents?.length) {
      validateSubagents(params.subagents);
      options.agents = Object.fromEntries(
        params.subagents.map((a) => [
          a.name,
          {
            description: a.description,
            prompt: a.prompt,
            ...subagentToolPolicy(a, toolPolicy),
            ...(a.model ? { model: a.model } : {}),
            ...(a.skills ? { skills: a.skills } : {}),
            ...(a.maxTurns != null ? { maxTurns: a.maxTurns } : {}),
            ...(a.effort ? { effort: a.effort } : {}),
          },
        ]),
      ) as Options['agents'];
    }

    // Architecture-specific config (merge provider-resolved config with user-supplied config)
    const config = { ...this._providerConfig, ...params.architectureConfig };

    if (config.claude_thinking) {
      const mode = config.claude_thinking as 'adaptive' | 'enabled';
      const budget = config.claude_thinking_budget as number | undefined;
      const userDisplay = config.claude_thinking_display as 'summarized' | 'omitted' | undefined;
      // Opus 4.7 silently changed `thinking.display` default to 'omitted' (thinking blocks
      // arrive with an empty `thinking` field). Restore the Opus 4.6-style 'summarized'
      // default for adaptive-only models unless the consumer overrides it.
      const display: 'summarized' | 'omitted' | undefined =
        userDisplay ?? (ADAPTIVE_THINKING_ONLY.has(resolvedModel) ? 'summarized' : undefined);

      if (mode === 'enabled' && ADAPTIVE_THINKING_ONLY.has(resolvedModel)) {
        console.warn(
          `[agent-adapters] Model "${resolvedModel}" only supports adaptive thinking. ` +
            `Auto-converting 'enabled' → 'adaptive'.`,
        );
        options.thinking = { type: 'adaptive', ...(display ? { display } : {}) } as Options['thinking'];
      } else if (mode === 'enabled') {
        options.thinking = {
          type: 'enabled',
          ...(budget ? { budgetTokens: budget } : {}),
          ...(display ? { display } : {}),
        } as Options['thinking'];
      } else {
        options.thinking = { type: 'adaptive', ...(display ? { display } : {}) } as Options['thinking'];
      }
    }
    if (config.claude_effort) {
      options.effort = config.claude_effort as Options['effort'];
    }

    // Preset-based system prompt
    if (config.claude_usePreset) {
      const presetName =
        config.claude_usePreset === true || config.claude_usePreset === 'claude_code'
          ? 'claude_code'
          : (config.claude_usePreset as string);

      const presetObj: Record<string, unknown> = {
        type: 'preset',
        preset: presetName,
      };

      if (params.systemPrompt) {
        presetObj.append = params.systemPrompt;
      }

      (options as Record<string, unknown>).systemPrompt = presetObj;
    }

    // CLI environment — always built, layered lowest to highest:
    //   process.env → ollama_baseUrl → CLAUDE_CODE_ENABLE_TODO_TOOLS → custom_env
    //   → CLAUDE_CODE_DISABLE_CRON.
    // The two adapter variables sit on opposite sides of `custom_env` on purpose:
    // - CLAUDE_CODE_ENABLE_TODO_TOOLS=1 (A01 "Task tracking", M16): on the Claude
    //   5.x models the CLI offers no task-tracking tool without it, so a
    //   plan-mode turn would degrade to prose-only planning. It goes BELOW
    //   `custom_env`, so a consumer / provider entry replaces it.
    // - CLAUDE_CODE_DISABLE_CRON=1: defence in depth for the hard-suppressed
    //   Cron* tools (A01), merged LAST so no `custom_env` / provider value can
    //   switch it off. It is NOT a guarantee on its own: an `env` block in a
    //   loaded settings.json tier is applied by the CLI after spawn and can
    //   override it — `options.disallowedTools` is the real gate.
    const customEnv = config.custom_env as Record<string, string> | undefined;
    options.env = {
      ...process.env,
      ...(config.ollama_baseUrl ? { ANTHROPIC_BASE_URL: config.ollama_baseUrl as string } : {}),
      CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
      ...customEnv,
      CLAUDE_CODE_DISABLE_CRON: '1',
    };
    // Origin of every env value, recorded in the same order as the merge above so
    // the last writer decides (M14 redaction by origin on `adapter_ready`). Values
    // the adapter set and `custom_env` left alone stay in clear; an adapter value
    // `custom_env` overrode is the consumer's and is redacted.
    const envOrigin: Record<string, ValueOrigin> = {};
    for (const key of Object.keys(process.env)) envOrigin[key] = 'host_env';
    if (config.ollama_baseUrl) envOrigin.ANTHROPIC_BASE_URL = 'adapter';
    envOrigin.CLAUDE_CODE_ENABLE_TODO_TOOLS = 'adapter';
    for (const key of Object.keys(customEnv ?? {})) envOrigin[key] = 'custom_env';
    envOrigin.CLAUDE_CODE_DISABLE_CRON = 'adapter';
    const sdkConfigOrigins: OriginEntry[] = Object.entries(envOrigin).map(([key, origin]) => ({
      path: ['options', 'env', key],
      origin,
    }));

    // MCP servers — SDK accepts all config types: stdio, SSE, HTTP, and SDK (in-process).
    // Our McpServerConfig union matches the SDK's McpServerConfig type.
    //
    // A key the CLI reserves for a built-in server (`workspace`) is skipped with one
    // warning, on every run: `registeredMcpServers` is the set actually handed to the
    // SDK, and the one the soft path-scope allow rules and the SDK-instance claim use.
    const registeredMcpServers: Record<string, McpServerConfig> = {};
    for (const [name, serverConfig] of Object.entries(params.mcpServers ?? {})) {
      if (CLAUDE_CODE_RESERVED_MCP_SERVER_KEYS.includes(name)) {
        yield {
          type: 'warning',
          message:
            `claude-code: MCP server "${name}" was not registered — the key "${name}" is reserved ` +
            'by the claude-code CLI for a built-in server (its tools include shell and web-fetch). ' +
            'Rename the server to make it available; the run continues with the other servers.',
        };
        continue;
      }
      registeredMcpServers[name] = serverConfig;
    }
    if (Object.keys(registeredMcpServers).length > 0) {
      const sdkServers: Record<string, unknown> = {};
      for (const [name, serverConfig] of Object.entries(registeredMcpServers)) {
        if ((serverConfig as McpSdkServerConfig).type === 'sdk') {
          // In-process SDK server — pass the instance directly
          const sdkConfig = serverConfig as McpSdkServerConfig;
          sdkServers[name] = { type: 'sdk', name: sdkConfig.name, instance: sdkConfig.instance };
        } else {
          // Stdio, SSE, HTTP — pass through as-is
          sdkServers[name] = serverConfig;
          // Their env and headers are consumer-supplied: redacted on adapter_ready.
          sdkConfigOrigins.push(
            { path: ['options', 'mcpServers', name, 'env'], origin: 'mcp_env' },
            { path: ['options', 'mcpServers', name, 'headers'], origin: 'mcp_headers' },
          );
        }
      }
      (options as Record<string, unknown>).mcpServers = sdkServers;
    }

    // Auto-approval. A deny always outranks it: a tool in a denied group stays
    // denied even when the consumer named it here, so denied names are stripped
    // rather than passed through to the SDK's permission allow-list. The
    // adapter-suppressed tools (harness scheduling and the unclassified engine
    // tools `McpTaskCheck`, `SavePlugin`, `SendToProject`, `SendToProjectContext`)
    // are stripped the same way. Under soft
    // path-scope a name here that restored a hidden identifier is also on the
    // residual `options.tools` and gets its by-name `permissions.allow` rule below.
    if (params.autoApproveTools?.length) {
      const denied = new Set(options.disallowedTools);
      options.allowedTools = params.autoApproveTools.filter((t) => !denied.has(t));
    }

    // Session resumption
    if (params.resumeSessionId) {
      options.resume = params.resumeSessionId;
    }

    // Filesystem path scoping (RuntimeExecuteParams.allowedPaths/disallowedPaths).
    // At either strength: realise allow-CONFINEMENT bound to `cwd ∪ allowedPaths`
    // (NOT a bare deny-list) via the default-deny `dontAsk` mode set on `options`
    // above, plus explicit `Read(…)`/`Edit(…)` allow rules for the ceiling and deny
    // rules for disallowedPaths. `Edit(…)` also bounds `Write`, so no rule names
    // `Write(`. Each absolute path is written `//<abs>/**` (claudeCodePathRule): the
    // CLI reads a single leading `/` as relative to the settings location (A01 L7).
    // When a path's realpath differs from the given spelling (a symlinked prefix,
    // e.g. macOS `/var/…` → `/private/var/…`; for a not-yet-existing path D26 —
    // realpath of the longest existing ancestor + the rest), the rule is emitted in
    // BOTH spellings, given first (claudeCodePathRuleSpellings): the deny so the
    // carve-out cannot be bypassed through the other spelling, the allow so a call
    // naming the ceiling in either spelling is admitted. A bare deny under `bypassPermissions` was decorative — bypass
    // auto-approves everything, so the deny never fired and out-of-ceiling
    // reads/writes (and a Bash-`cat` bypass) leaked. Opt-in `claude_sandbox.enabled`
    // + a host with bubblewrap/seatbelt (a confirmed hard gate) keeps all of that and
    // adds `options.sandbox` below, which bounds the run's subprocesses at the OS
    // syscall level (managed allow-read confinement included); the built-in file
    // tools stay bounded by the permission rules.
    if (pathScope.requested) {
      // Config-discovery containment: exclude the global `~/.claude` ('user') tier so
      // ambient global settings / on-disk skill discovery cannot re-widen the agent's
      // reach. Inline skills ride on `options.plugins` and are unaffected. The trigger
      // is a supplied path field (`allowedPaths`/`disallowedPaths`) at either strength,
      // never `claude_sandbox.enabled` on its own: with no path field no scope is
      // requested and `settingSources` (like `permissionMode`) stays as it is. This
      // value is assigned, not merged, so no consumer-side 'user' tier survives it.
      options.settingSources = ['project', 'local'];

      if (pathScope.allowed.length) {
        options.additionalDirectories = pathScope.allowed;
      }

      // Every path-scoped run, soft and confirmed hard alike: both run `dontAsk`,
      // so both need the same default-deny allow set and deny rules.
      {
        // The M18 deny is applied LAST on this shared rule surface and is never
        // re-widened by a path-scope allow rule: a tool in a denied group gets
        // no allow rule generated for it at all. (`options.disallowedTools`
        // already removes it from the catalog; this keeps the two surfaces from
        // contradicting each other, which is exactly why the deny does not ride
        // `permissions.allow`/`deny` itself.)
        const deniedGroupSet = new Set(deniedGroups);
        const fsRules = (p: string) =>
          claudeCodePathRuleSpellings(p, claudeCodePathRealpath).flatMap((s) => [
            ...(deniedGroupSet.has('file-read') ? [] : [claudeCodePathRule('Read', s)]),
            ...(deniedGroupSet.has('file-write') ? [] : [claudeCodePathRule('Edit', s)]),
          ]);
        const ceiling = [params.cwd ?? process.cwd(), ...pathScope.allowed];
        // Consumer MCP servers stay callable under path-scope (M04/M15): `dontAsk`
        // refuses anything not pre-approved, so each server the consumer passed gets
        // one per-server rule. Only `registeredMcpServers` — never `.mcp.json`,
        // plugin or connector servers, never a server-less `mcp__*`. The rules name
        // no built-in, so an M18 deny is never re-widened by them.
        // By-name rules (A01): every `none`-class identifier on the residual list,
        // aliases included (web by name, never a wildcard), plus every identifier
        // `autoApproveTools` restored; none for `AskUserQuestion`; at a confirmed
        // hard gate also `Bash`, `Monitor`, `REPL` and `Skill`. Built from the
        // residual list, so a layer-1 denied or still-hidden identifier gets none.
        const nameRules = claudeCodeAllowNameRules(
          toolPolicy?.allow ?? [],
          hiding.restored,
          pathScope.strength === 'hard' ? 'hard' : 'soft',
        );
        const allow = [
          ...ceiling.flatMap(fsRules),
          ...Object.keys(registeredMcpServers).map(claudeCodeMcpAllowRule),
          ...nameRules,
        ];
        // Deny rules stay complete regardless — a carve-out must still be denied
        // for a group that is otherwise allowed.
        // `Edit(…)` also bounds `Write`, so no rule names `Write(`.
        const deny = pathScope.disallowed.flatMap((p) =>
          claudeCodePathRuleSpellings(p, claudeCodePathRealpath).flatMap((s) => [
            claudeCodePathRule('Read', s),
            claudeCodePathRule('Edit', s),
          ]),
        );
        options.settings = { permissions: { allow, deny } } as Options['settings'];
      }

      const sandbox = getClaudeSandboxConfig(config);
      if (sandbox?.enabled) {
        if (pathScope.strength === 'hard') {
          // Managed allow-read confinement: the SDK's default read model is
          // deny-based, so merely allowing the scope would not exclude the rest —
          // `allowManagedReadPathsOnly` makes `allowRead` (`cwd ∪ allowedPaths` plus
          // the consumer's own entries) the only readable set for subprocesses.
          options.sandbox = {
            enabled: true,
            filesystem: {
              allowWrite: [...pathScope.allowed, ...(sandbox.filesystem?.allowWrite ?? [])],
              denyWrite: [...pathScope.disallowed, ...(sandbox.filesystem?.denyWrite ?? [])],
              denyRead: [...pathScope.disallowed, ...(sandbox.filesystem?.denyRead ?? [])],
              allowManagedReadPathsOnly: true,
              allowRead: [
                params.cwd ?? process.cwd(),
                ...pathScope.allowed,
                ...(sandbox.filesystem?.allowRead ?? []),
              ],
            },
          } as Options['sandbox'];
        } else {
          yield {
            type: 'warning',
            message:
              'claude-code: claude_sandbox.enabled was requested but this host has no OS sandbox ' +
              '(bubblewrap on Linux / seatbelt on macOS) — filesystem path scope degraded hard→soft. ' +
              'The gate is model-visible permission rules only, NOT OS-syscall enforced, ' +
              'and its subprocesses are no longer OS-bounded.',
          };
        }
      }
    }

    // Cross-session ingress (M14/A01) — PINNED, not configurable. `crossSessionInbound`
    // is a `Settings` key, and left unset it follows permission-mode parity: a
    // `bypassPermissions` library run would auto-accept an inbound turn from any other
    // bypass session on the machine. A library embedded in someone else's process is
    // not the layer that decides to accept traffic from another session, so every run
    // refuses. MERGED into whatever the path-scope branch above wrote (its
    // `permissions` must survive) — and never via `managedSettings`, which drops a
    // non-allowlisted key silently. The pinned value reaches the consumer through the
    // redacted `sdkConfig` on `adapter_ready`, so a posture they could not choose is
    // at least one they can see.
    options.settings = {
      ...((options.settings as Record<string, unknown> | undefined) ?? {}),
      crossSessionInbound: 'refuse',
    } as Options['settings'];

    // User input — unified bridge covering two SDK-side channels:
    //  (a) AskUserQuestion tool (first-class model tool) via the unconditional
    //      PreToolUse hook's bridge predicate (canUseTool only enables the tool
    //      in the catalog and fails closed; it never bridges)
    //  (b) MCP elicitation (server-side side-channel) via options.onElicitation
    // Both are pumped through a single queue into the main event loop so we can
    // yield a UnifiedEvent, await the handler, and resolve the SDK promise.
    // Declared ahead of the unconditional PreToolUse hook below so that hook can
    // reach the queue and the effective handler.
    type PendingUserInput =
      | {
          kind: 'model-tool';
          req: UserInputRequest;
          resolveResponse: (r: UserInputResponse) => void;
        }
      | {
          kind: 'mcp-elicitation';
          req: UserInputRequest;
          legacy: ElicitationRequest;
          resolveResponse: (r: ElicitationResponse) => void;
        };
    const pendingUserInputs: PendingUserInput[] = [];
    let userInputWaker: (() => void) | null = null;
    /**
     * The entry the drain has taken off the queue and not yet settled. Between the
     * `shift()` and the settle the drain yields (`user_input_request`, the legacy
     * `elicitation_request`) and awaits the handler, and a consumer that abandons
     * the stream at one of those yields ends the generator with the entry in
     * neither the queue nor anyone's hands. `settleAllPending()` settles it too, so
     * the bridge hook awaiting it is released with a cancel deny on that exit as well.
     */
    let drainingUserInput: PendingUserInput | null = null;

    /**
     * Settle a pending request without an answer. `'cancel'` and `'decline'` are the
     * two shapes both response types share, so one call site covers both variants —
     * TypeScript will not narrow the union's `resolveResponse` down to a common
     * signature on its own, and writing the branch out inline meant three copies of
     * an if/else whose arms were character-for-character identical.
     */
    const settleUnanswered = (p: PendingUserInput, action: 'cancel' | 'decline'): void => {
      if (p.kind === 'model-tool') p.resolveResponse({ action });
      else p.resolveResponse({ action });
    };

    /**
     * Settle EVERY outstanding request and empty the queue. Idempotent, so the
     * teardown that always runs it costs nothing when the drain already did.
     *
     * The invariant it exists for: a promise the SDK is awaiting must never outlive
     * the run. Each entry holds an unresolved promise the SDK parked a call on — the
     * `PreToolUse` bridge hook for an `AskUserQuestion` (`model-tool`), or an
     * `onElicitation` call — and resolving it is the only thing that lets that call,
     * and the closure behind it, go. For the hook a `cancel` becomes a deny carrying
     * the cancel reason, so the engine's tool call ends instead of hanging. Resolving
     * an already-settled entry is a no-op, so the in-flight entry is settled here
     * unconditionally.
     */
    const settleAllPending = (action: 'cancel' | 'decline' = 'cancel'): void => {
      const draining = drainingUserInput;
      drainingUserInput = null;
      if (draining) settleUnanswered(draining, action);
      for (const p of pendingUserInputs.splice(0)) settleUnanswered(p, action);
    };

    /**
     * Tool-use ids of the `AskUserQuestion` calls the `PreToolUse` bridge answered —
     * with the human's answer, a decline or a cancel alike. The engine reports such a
     * call's tool_result as an error because the answer rides a hook deny; the
     * tool_result mapping reads this set to tell a bridged answer from a refusal.
     */
    const bridgeAnsweredToolUseIds = new Set<string>();

    // Resolve effective handler: onUserInput wins; otherwise bridge onElicitation.
    const effectiveUserInputHandler: UserInputHandler | undefined = params.onUserInput
      ? params.onUserInput
      : params.onElicitation
        ? async (req) => {
            const legacyResp = await params.onElicitation!({
              elicitationId: req.requestId,
              source: req.origin,
              message: req.questions[0]?.question ?? '',
              requestedSchema: (req.native as { requestedSchema?: Record<string, unknown> } | undefined)
                ?.requestedSchema,
              mode: (req.native as { mode?: 'form' | 'url' } | undefined)?.mode,
              url: (req.native as { url?: string } | undefined)?.url,
              native: req.native,
            });
            return {
              action: legacyResp.action,
              answers:
                legacyResp.action === 'accept' && legacyResp.content
                  ? [[JSON.stringify(legacyResp.content)]]
                  : undefined,
            };
          }
        : undefined;

    // Outbound peer messaging (M06/A01) — a `query()` run registers as an addressable
    // peer, and `SendMessage({to})` can inject a prompt into ANY session of the same
    // user. The same tool is how the model re-enters a subagent it spawned, so the
    // gate cannot be the tool list (nor a `delegation` deny — both close re-entry
    // too); it is a predicate on the argument. A `to` naming a task this run started
    // (by task id, id prefix, or the `name` given at spawn) is allowed; anything else
    // is denied with a reason the model can act on.
    //
    // A PreToolUse hook rather than `canUseTool`, and registered on every run: the
    // callback is installed only when the consumer supplies a user-input handler;
    // outside path-scope the run is in `bypassPermissions`, where the SDK does not
    // consult `canUseTool` for a tool the mode auto-approves; and under `dontAsk`
    // (path-scope, either strength) the mode refuses before the callback is reached. A gate
    // there would not fire. The hook runs before the permission stage, in either
    // mode. It carries no matcher, so it sees every tool call, records the `name`
    // of every `Agent`/`Task` spawn (the handle the model is told to address), and
    // carries three predicates:
    //  1. the `SendMessage` `to` predicate above;
    //  2. with `subagentsExclusive: true`, a deny of an `Agent`/`Task` call whose
    //     `subagent_type` names no definition in `subagents` (an errored
    //     tool_result; the run continues, no new UnifiedEvent). It must hold under
    //     `bypassPermissions` and with `Agent` in `autoApproveTools`
    //     (`allowedTools`), where an auto-approved `Agent` never reaches
    //     `canUseTool`;
    //  3. with a user-input handler in play, the `AskUserQuestion` bridge: it emits
    //     `user_input_request`, awaits the handler and returns a deny whose reason
    //     is the answer (or the decline / cancel).
    // The entry carries `timeout: ASK_USER_QUESTION_HOOK_TIMEOUT_S` so the engine's
    // default 10-minute hook timeout never cuts off a human answer; the two
    // synchronous predicates on the same entry return at once and are unaffected.
    {
      const existingHooks = (options.hooks ?? {}) as Record<string, unknown[]>;
      options.hooks = {
        ...existingHooks,
        PreToolUse: [
          ...(existingHooks.PreToolUse ?? []),
          {
            hooks: [
              (async (hookInput, hookToolUseId, hookOptions) => {
                const input = hookInput as PreToolUseHookInput;
                const { tool_name: toolName } = input;
                const toolInput = input.tool_input as Record<string, unknown> | undefined;
                if (toolName === 'AskUserQuestion' && effectiveUserInputHandler) {
                  // The AskUserQuestion bridge (M01/A01): the hook runs before the
                  // permission stage, so it answers under `bypassPermissions` and under
                  // `dontAsk` (path-scope, either strength), where the mode alone would refuse the
                  // tool. The answer returns to the model as the deny reason.
                  const questions = askUserQuestionQuestions(toolInput);
                  const requestId = input.tool_use_id ?? hookToolUseId ?? '';
                  const req: UserInputRequest = {
                    requestId,
                    source: 'model-tool',
                    origin: 'claude-code',
                    questions,
                    native: toolInput,
                  };
                  // Settled by the drain (answer, decline) or, on every exit path of the
                  // run, by `settleUnanswered` / `settleAllPending` with a cancel. The
                  // hook's own abort signal is raced as well: when the engine gives up on
                  // the hook (its timeout, a torn-down query) the entry leaves the queue
                  // and the hook returns a cancel deny rather than awaiting a consumer
                  // answer no one will read.
                  const hookSignal = hookOptions?.signal;
                  const res = await new Promise<UserInputResponse>((resolve) => {
                    const entry: PendingUserInput = { kind: 'model-tool', req, resolveResponse: resolve };
                    if (hookSignal?.aborted) {
                      resolve({ action: 'cancel' });
                      return;
                    }
                    hookSignal?.addEventListener(
                      'abort',
                      () => {
                        const at = pendingUserInputs.indexOf(entry);
                        if (at !== -1) pendingUserInputs.splice(at, 1);
                        resolve({ action: 'cancel' });
                      },
                      { once: true },
                    );
                    pendingUserInputs.push(entry);
                    userInputWaker?.();
                    userInputWaker = null;
                  });
                  if (requestId) bridgeAnsweredToolUseIds.add(requestId);
                  return {
                    continue: true,
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: formatUserAnswer(questions, res),
                    },
                  };
                }
                if (toolName === 'Agent' || toolName === 'Task') {
                  // Definitions-only delegation: refused before any helper starts, so a
                  // denied spawn never registers a name `SendMessage` could address.
                  const refusal = exclusiveAgentTypes
                    ? subagentsExclusiveDenial(toolInput, exclusiveAgentTypes)
                    : undefined;
                  if (refusal !== undefined) {
                    return {
                      continue: true,
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'deny',
                        permissionDecisionReason: refusal,
                      },
                    };
                  }
                  if (typeof toolInput?.name === 'string') {
                    ownAgentNames.add(toolInput.name);
                    // Re-entry attribution: the name becomes `name → taskId` once the
                    // first `task_started` carrying this call's id arrives.
                    const spawnCallId = input.tool_use_id ?? hookToolUseId;
                    if (spawnCallId) spawnNameByAgentCallId.set(spawnCallId, toolInput.name);
                  }
                }
                if (toolName !== 'SendMessage') return { continue: true };
                const to = toolInput?.to;
                if (isOwnSubagentAddress(to, ownTaskIds, ownAgentNames)) {
                  // Re-entry attribution: recorded HERE, when the gate admits the call and
                  // before it runs — a helper whose cycle ends between the call and its
                  // `tool_result` is resumed before that result arrives. A `to` that names
                  // no single helper, or a non-string message, is admitted unrecorded.
                  const message = toolInput?.message;
                  const sendCallId = input.tool_use_id ?? hookToolUseId;
                  const target = resolveOwnSubagentTaskId(to, ownTaskIds, ownAgentNames, taskIdsBySpawnName);
                  if (target !== undefined && typeof message === 'string' && sendCallId) {
                    const pending = pendingSendsByTaskId.get(target);
                    if (pending) pending.push({ callId: sendCallId, text: message });
                    else pendingSendsByTaskId.set(target, [{ callId: sendCallId, text: message }]);
                  }
                  return { continue: true };
                }
                return {
                  continue: true,
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason:
                      `SendMessage to ${JSON.stringify(to)} is not allowed: this run may only address ` +
                      'its own subagents (the agents it spawned with the Agent tool). Messaging other ' +
                      'sessions, peers or teammates is disabled.',
                  },
                };
              }) satisfies HookCallback,
            ],
            timeout: ASK_USER_QUESTION_HOOK_TIMEOUT_S,
          } satisfies HookCallbackMatcher,
        ],
      } as Options['hooks'];
    }

    // Background-task disable lever (M17, L3). The SDK exposes no option to
    // forbid backgrounding, so the lever is a PreToolUse hook denying any Bash
    // call that asks for it. The deny reason tells the model what to do instead,
    // so the command runs synchronously inside the turn rather than failing.
    if (config.claude_disallowBackgroundBash === true) {
      const existingHooks = (options.hooks ?? {}) as Record<string, unknown[]>;
      options.hooks = {
        ...existingHooks,
        PreToolUse: [
          ...(existingHooks.PreToolUse ?? []),
          {
            matcher: 'Bash',
            hooks: [
              async (input: unknown) => {
                const toolInput = (input as { tool_input?: Record<string, unknown> }).tool_input;
                if (toolInput?.run_in_background !== true) return { continue: true };
                return {
                  continue: true,
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason:
                      'Background execution is disabled for this run (claude_disallowBackgroundBash). ' +
                      'Re-run the command without run_in_background and wait for it to finish.',
                  },
                };
              },
            ],
          },
        ],
      } as Options['hooks'];
    }

    // Settles when this run is aborted (explicitly or by `timeoutMs`). Raced
    // against everything the loop can park on — the SDK's next message and the
    // consumer's user-input handler — so abort() is enforceable even when the
    // other side never responds. Never rejects.
    const abortSignal = run.abortController.signal;
    const abortPromise = new Promise<'abort'>((resolve) => {
      if (abortSignal.aborted) resolve('abort');
      else abortSignal.addEventListener('abort', () => resolve('abort'), { once: true });
    });

    // Streaming-input mode: messages accepted via pushMessage() that still need
    // a `user_message` event emitted into the loop. The push channel itself is
    // built below (just before query()); these two queues are drained together
    // at the top of the main loop and share the userInputWaker wake mechanism.
    const pendingPushEmits: { text: string; images?: ImageInput[]; timestamp: number }[] = [];

    // (a) canUseTool — the catalog enabler, installed iff a user-input handler is
    // wired (`onUserInput`, or `onElicitation` bridged into it) (A01).
    // Supplying the callback is what makes the SDK spawn the CLI with
    // `--permission-prompt-tool stdio`; without that flag the CLI disables
    // AskUserQuestion in non-interactive mode, so the tool never enters the catalog.
    // The callback is NOT the bridge — the PreToolUse hook predicate above is.
    // Under `bypassPermissions` the callback is not consulted for a tool the
    // mode auto-approves, and under `dontAsk` the mode refuses first, so a call
    // that does reach it is one neither mode settled. What it answers is a
    // fail-closed safeguard (A01 User input bullet):
    //  - AskUserQuestion reaches it only if the hook did not answer: deny with a
    //    message, enqueue nothing — never a second bridge.
    //  - any other tool under path-scope: deny, at either strength, for the same
    //    reason at both: both run `dontAsk` with the same default-deny allow set
    //    (path rules, MCP server rules, by-name rules), such a call was not
    //    pre-approved by it, and allowing it would re-widen M15's ceiling. At a
    //    confirmed hard gate the boundary is the permission rules, with the OS
    //    sandbox for subprocesses.
    //  - any other tool outside path-scope: allow. Under bypassPermissions only
    //    AskUserQuestion has been measured reaching the callback.
    // EnterPlanMode and ExitPlanMode share AskUserQuestion's catalog gate: in
    // the allowlist (`options.tools`) they enter the catalog only while this
    // callback is installed. The adapter does not install it for plan mode —
    // that would also put AskUserQuestion in the catalog with no handler behind
    // it, and a submitted plan would have nowhere to go (A01).
    if (effectiveUserInputHandler) {
      options.canUseTool = (async (toolName: string, input: Record<string, unknown>) => {
        if (toolName === 'AskUserQuestion') {
          return {
            behavior: 'deny',
            message:
              'AskUserQuestion was refused by the agent-adapters fail-closed safeguard: the question ' +
              'did not pass through the adapter\'s user-input bridge, so it was not shown to the user ' +
              'and no answer is available.',
          } as const;
        }
        if (pathScope.requested) {
          return {
            behavior: 'deny',
            message:
              `The ${toolName} call was refused by the agent-adapters fail-closed safeguard: under ` +
              'path-scope a tool call outside the pre-approved allow set is not permitted.',
          } as const;
        }
        return { behavior: 'allow', updatedInput: input } as const;
      }) as Options['canUseTool'];
    }

    // (b) MCP elicitation — same queue, separate entry kind
    if (effectiveUserInputHandler) {
      options.onElicitation = (async (sdkReq: {
        serverName: string;
        message: string;
        mode?: 'form' | 'url';
        url?: string;
        elicitationId?: string;
        requestedSchema?: Record<string, unknown>;
      }) => {
        const legacy: ElicitationRequest = {
          elicitationId: sdkReq.elicitationId ?? `${sdkReq.serverName}-${Date.now()}`,
          source: sdkReq.serverName,
          message: sdkReq.message,
          requestedSchema: sdkReq.requestedSchema,
          mode: sdkReq.mode,
          url: sdkReq.url,
          native: sdkReq,
        };
        const req: UserInputRequest = {
          requestId: legacy.elicitationId,
          source: 'mcp-elicitation',
          origin: legacy.source,
          questions: [
            {
              question: legacy.message,
              placeholder: legacy.mode === 'url' ? legacy.url : undefined,
            },
          ],
          native: sdkReq,
        };
        const res = await new Promise<ElicitationResponse>((resolve) => {
          pendingUserInputs.push({ kind: 'mcp-elicitation', req, legacy, resolveResponse: resolve });
          userInputWaker?.();
          userInputWaker = null;
        });
        return { action: res.action, content: res.content };
      }) as Options['onElicitation'];
    }

    const rawMessages: NormalizedMessage[] = [];
    let sessionId: string | undefined;
    // parent_tool_use_id → task_id lookup. Populated on `system` subtype
    // `task_started`; read on every delta/tool event to resolve subagentTaskId.
    const subagentTaskIdByParentToolUseId = new Map<string, string>();
    // The SDK multiplexes real subagents and engine-backgrounded side work onto
    // ONE `task_*` channel, and only `task_started` carries the discriminator
    // (`task_type`) — `task_progress` / `task_notification` carry just the id.
    // So the kind is captured once here and every later message for that id is
    // routed through it: subagent kinds → `subagent_*` (M06), shell/monitor/
    // workflow → `background_task_*` (M17). See ./claude-code.background-hold.ts
    // for the settlement invariant this registry enforces.
    const tasks = createTaskRegistry();
    /** Agent-team teammates seen on the task channel — never surfaced (M06). */
    const teammateTaskIds = new Set<string>();
    /**
     * The status the engine's `task_updated` patch reported for a subagent whose
     * `task_notification` has not landed yet. Needed for the one re-entry shape that
     * would otherwise NEST two cycles: the model re-enters a helper after the engine
     * patched it finished but before it notified. See the task_started branch.
     */
    const patchedStatusById = new Map<string, unknown>();
    /**
     * Ids whose previous cycle was closed at re-entry, so its late notification is
     * owed — mapped to that cycle's `tool_use_id`, which the notification echoes, so a
     * stale notification is told apart from the live cycle's by id, never by timing.
     */
    const staleNotificationOwed = new Map<string, string>();
    /** The `tool_use_id` of each subagent's currently reported cycle. */
    const cycleToolUseIdById = new Map<string, string>();
    // Re-entry `toolUseId` attribution (A01, M06). A resumption the SDK queued for a
    // still-running helper reports the SPAWN's `tool_use_id`, not the `SendMessage`
    // that caused it; these four maps let the emitted `subagent_started.toolUseId`
    // name that call instead. Internal routing keeps reading the raw SDK id. All four
    // are written by the `PreToolUse` gate (declared above, invoked only once `query()`
    // runs) and cleared in the run's final `finally`.
    /**
     * `taskId → toolUseId` of the FIRST `subagent_started` for that task — the spawn
     * id. Kept apart from `cycleToolUseIdById`, which every cycle overwrites.
     */
    const spawnToolUseIdByTaskId = new Map<string, string>();
    /** Gate-admitted `Agent`/`Task` call id → the `name` it gave the helper. */
    const spawnNameByAgentCallId = new Map<string, string>();
    /**
     * Spawn name → the `taskId`s it was given to (on each helper's first
     * `task_started`). A name mapping to more than one `taskId` resolves to none.
     */
    const taskIdsBySpawnName = new Map<string, Set<string>>();
    /** `taskId → gate-admitted SendMessage calls to it`, in send order. */
    const pendingSendsByTaskId = new Map<string, Array<{ callId: string; text: string }>>();
    /**
     * Drop the pending entry whose `callId` is `callId`, wherever it is (A01: a send
     * ending in an errored `tool_result` is removed on that result). Other entries,
     * older ones included, stay. No entry with that id → nothing changes.
     */
    const removePendingSend = (callId: string): void => {
      if (!callId) return;
      for (const [taskId, pending] of pendingSendsByTaskId) {
        const at = pending.findIndex((p) => p.callId === callId);
        if (at === -1) continue;
        pending.splice(at, 1);
        if (pending.length === 0) pendingSendsByTaskId.delete(taskId);
        return;
      }
    };
    /**
     * Whether this run has already reported an unrecognized SDK task status. The M06
     * drift signal is at most ONE `warning` per run, however many unknown statuses
     * arrive during it. Per-RUN, not module-level: a module-level flag would leak
     * across runs and suppress the next run's signal entirely.
     */
    let unknownSubagentStatusWarned = false;
    // Track task-tracking tool_use IDs (TodoWrite or the TaskCreate/TaskGet/
    // TaskUpdate/TaskList family) so we can suppress their matching tool_result
    // (both the UnifiedEvent and the ContentBlock in rawMessages). That
    // tool_result payload is redundant with the snapshot already surfaced via
    // `todoList` / `todo_list_updated`.
    const pendingTodoToolUseIds = new Set<string>();
    // `TaskCreate` tool_use ids awaiting their tool_result, which is where the
    // engine reports the id it assigned, plus the resulting alias
    // (assigned id → the toolUseId the snapshot keys that item by).
    const taskCreateToolUseIds = new Set<string>();
    const serverTaskIdToToolUseId = new Map<string, string>();
    // Snapshot ids of created tasks whose tool_result did not name an assigned id,
    // oldest first. The last-resort reconciliation: with exactly one outstanding and
    // a TaskUpdate arriving for an id we have never seen, the two must be the same
    // task, so the alias can be recovered without the engine having said so in prose.
    // Ambiguous cases (two or more outstanding) are left alone rather than guessed.
    // Item ids, not tool_use ids: for a single create the two are the same, but a
    // batch contributes one entry PER ITEM, so the count stays honest either way.
    const unresolvedTaskCreateItemIds: string[] = [];
    // The snapshot ids a `TaskCreate` produced, in item order, awaiting the
    // tool_result that names the ids the engine assigned them. Recorded for EVERY
    // create, not just batches: the id the snapshot keyed the item by is
    // `taskId ?? id ?? toolUseId` (see resolveTaskItemId), so a create that carried
    // its own `id` is NOT filed under its tool_use id, and queueing the tool_use id
    // would alias a later update onto an item that does not exist. `batch` says
    // which extraction the tool_result needs: positional multi-id for a batch
    // (ids[i] belongs to item i, the only mapping a batch result can offer), the
    // proven single-id prose match otherwise.
    const createdTaskItemIdsByToolUseId = new Map<string, { itemIds: string[]; batch: boolean }>();
    // Unmergeable WRITE shapes already reported this run, keyed by tool + sorted
    // input keys. A model that consistently emits an unhandled spelling would
    // otherwise warn on every call and drown the side-band — the same reason the
    // subagent-status warning above latches. Each distinct lost shape is reported
    // once; a repeat of one already reported is not.
    const warnedUnmergeableTaskShapes = new Set<string>();
    // Scoped to this execute() call, so a resumed session starts with an
    // empty snapshot. TodoWrite is immune (the model always resends the full
    // list), but a TaskUpdate referencing a taskId created in a prior turn/
    // session has no existing entry to merge fields against and produces a
    // stub with blank content instead of the real one. Fixing this needs
    // session-level state persisted across execute() calls, out of scope here.
    let lastTodoSnapshot: TodoItem[] | undefined;

    // Timeout handling
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    /**
     * Why this run is ending, once something has aborted it. All three arrive at the
     * same place — a tripped `AbortController` — so the reason has to be carried
     * alongside, and every exit path must report the SAME one. It is a single
     * closure because there are four such paths and they used to hold three copies
     * of the same ternary, which is exactly how a fourth reason gets added to some
     * of them and not the others.
     */
    let backgroundHoldExpiredAfterMs: number | null = null;
    const terminalRuntimeError = (): AdapterError =>
      timedOut
        ? new AdapterTimeoutError('claude-code', params.timeoutMs!)
        : run.idleExpired
          ? new AdapterIdleTimeoutError('claude-code', params.idleTimeoutMs!)
          : run.capExpired
          ? capExpiryError('claude-code', run.capExpired, params)
          : backgroundHoldExpiredAfterMs !== null
          ? new AdapterBackgroundHoldExpiredError('claude-code', backgroundHoldExpiredAfterMs)
          : new AdapterAbortError('claude-code');
    /**
     * End this run the one way it is allowed to end abnormally: settle whatever the
     * SDK is still awaiting, CLOSE EVERY SUBAGENT THIS RUN STILL HAS OPEN, then yield
     * the terminal error. Callers `return` straight after.
     *
     * The flush is the M06 obligation: a run-level termination — `abort()`,
     * `timeoutMs`, a background hold-cap expiry, a `subagentTimeoutMs` expiry — must not leave a `subagent_started`
     * without its counterpart, or a consumer pairing them live waits forever for a
     * cleanup step that never fires. It reports on the ADAPTER'S TRACKING, not on the
     * subagent: it says this run stopped tracking that delegation, not that the helper
     * agent's own execution ended.
     *
     * Deliberately the opposite of the `background_task_*` rule. Background work
     * outlives the run and only the engine can honestly report its completion, so a
     * remaining background task is ABANDONED on a cap expiry. A subagent ends WITH the
     * run, so the adapter is the party that can report its end truthfully — hence the
     * `isBackground` filter below. Synthesizing a subagent event for a backgrounded
     * shell command would be a category error.
     *
     * `tasks.settle()` removes from `inFlight`, so a subagent that already reported its
     * own `task_notification` is naturally absent here — which is how "at most one
     * `subagent_completed` per `subagent_started`" falls out of the data structure
     * rather than out of a second bookkeeping set. It also settles the open probe about
     * `Query.interrupt()`: if the SDK settles an in-flight task as `'stopped'`, that
     * status is the one reported and this flush cannot overwrite it. Note this is the
     * registry's `inFlight`, NOT the `kindById` map behind `tasks.kind()` — that map
     * never drops an entry (late notifications still have to route), so walking it
     * would re-close every subagent the run ever started.
     *
     * The flush is ONE generator called from every path that ends this run — the three
     * terminal reasons below, an SDK iterator throw, and the ordinary loop exit — for
     * the same reason `terminalRuntimeError()` above is one closure: those exit paths
     * used to hold copies of the same ternary, and that is exactly how a fifth path
     * gets half the teardown. It settles every task it closes, so two paths
     * overlapping (a throw after a partial flush) still cannot double-close.
     *
     * The guarantee is AT MOST ONCE PER `taskId` PER TERMINATION, not per `taskId` for
     * the whole run: a re-entered subagent (`SendMessage`) legitimately carries a
     * second lifecycle pair under the same id, so a run-wide "already closed this id"
     * set would leave a re-opened cycle unpaired. What is closed is exactly what is
     * unpaired at this moment — a subagent that settled and had not yet been
     * re-entered is not in flight, and nothing is synthesized for it.
     */
    // ── Compaction (A01 Event mapping, M01 compaction events) ──
    // A `compact_boundary` is held back as `pendingCompact` until its summary is known:
    // the `PostCompact` hook's (preferred) or the synthetic `user` frame's (fallback)
    // may arrive after the boundary. It is emitted as soon as the hook's summary is
    // there, or before the first frame that shows none will come (`endsCompactionWindow`),
    // and at the latest on every path that ends the run — so it is never lost, and
    // `compact_started`, `compact`, `result` keep their order.
    let pendingCompact: PendingCompact | null = null;
    /** Boundaries seen this run; a boundary's ordinal is its `PendingCompact.index`. */
    let compactBoundaryCount = 0;
    /** Main-session `PostCompact` hook calls this run, paired with boundaries by ordinal. */
    let postCompactHookCount = 0;
    /** A hook summary that arrived before its boundary, keyed by that boundary's ordinal. */
    let earlyHookSummary: { index: number; summary?: string } | null = null;
    /** A synthetic-frame summary that arrived before its boundary (same compaction window). */
    let earlySyntheticSummary: string | undefined;
    /** Whether a `compact_failed` was already emitted since the last compaction opened. */
    let compactFailedEmitted = false;
    /**
     * Whether a compaction is open (M01 compaction events, A01 Event mapping): from
     * the first `status` `compacting` until its `compact_boundary`, its
     * `compact_failed` or the turn's `result`. While it is open, a repeated
     * `compacting` (the engine re-reports about every 30 s) yields nothing, so one
     * compaction yields at most one `compact_started`. A run that ends with it open
     * (abort, idle clock, SDK error, end of stream) emits neither `compact` nor
     * `compact_failed` for it: only a boundary that arrived is ever flushed.
     */
    let compactionOpen = false;
    /**
     * Per turn, reset after the turn's `result`: whether a `compact_boundary` frame or a
     * `status` frame with `compact_result: 'failed'` was seen. The local-command `result`
     * fallback `compact_failed` reads it (it fires only when neither was seen).
     */
    const compactTurn = { boundarySeen: false, failedSeen: false };
    /**
     * Per turn, reset at every `result` (M08, A01 Per-capability consumption — Frames
     * to calls): the turn's main-session model calls, keyed by `message.id`, in the
     * order seen. A call OPENS at a `message_start` stream event with
     * `parent_tool_use_id == null`; its input side (`input`, normalized with
     * `normalizeClaudeUsage`) comes from the `assistant` frame(s) with the same id, and
     * its output side (`outputTokens`) from the LAST `message_delta` after that
     * `message_start`. The two may arrive in either order. An entry created by an
     * `assistant` frame alone is not a call opened by the rule and never becomes the
     * last call on its own. Subagent frames never touch it. A `compact_boundary`
     * discards it, so after a mid-turn auto-compaction only a call opened after the
     * boundary counts.
     */
    const mainCalls = new Map<string, { input?: UsageStats; outputTokens?: number }>();
    /** `message.id` of the turn's latest main-session `message_start`, or undefined. */
    let latestMainCallId: string | undefined;
    const mainCallEntry = (id: string): { input?: UsageStats; outputTokens?: number } => {
      let entry = mainCalls.get(id);
      if (!entry) {
        entry = {};
        mainCalls.set(id, entry);
      }
      return entry;
    };
    const resetMainCalls = (): void => {
      mainCalls.clear();
      latestMainCallId = undefined;
    };
    const flushPendingCompact = function* (): Generator<UnifiedEvent> {
      if (!pendingCompact) return;
      const p = pendingCompact;
      pendingCompact = null;
      const summary = p.hookSummary ?? p.syntheticSummary;
      yield {
        type: 'compact',
        trigger: p.trigger,
        preTokens: p.preTokens,
        ...(p.postTokens !== undefined ? { postTokens: p.postTokens } : {}),
        ...(p.durationMs !== undefined ? { durationMs: p.durationMs } : {}),
        ...(summary !== undefined ? { summary } : {}),
      };
    };
    const flushOpenSubagents = function* (): Generator<UnifiedEvent> {
      // The run is ending: no per-unit cap may fire while the consumer holds one of
      // the events below and replace the reason the run is actually ending for.
      run.caps.dispose();
      for (const taskId of [...tasks.inFlight]) {
        if (tasks.kind(taskId)?.isBackground) continue;
        tasks.settle(taskId);
        yield { type: 'subagent_completed', taskId, status: 'aborted' };
      }
    };
    const endRunTerminally = function* (): Generator<UnifiedEvent> {
      // Latched BEFORE the flush yields: a clock that fires while the consumer holds a
      // synthesized `subagent_completed` must not rewrite the terminal reason.
      const error = terminalRuntimeError();
      settleAllPending();
      // A held-back compaction is reported, without a summary if none came, before
      // the run ends — a `compact` is never lost.
      yield* flushPendingCompact();
      yield* flushOpenSubagents();
      yield { type: 'error', error, phase: 'runtime' };
    };
    if (params.timeoutMs) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        this.interruptRun(run);
        run.abortController.abort();
      }, params.timeoutMs);
    }
    // The idle clock (M01): advances only while nothing is outstanding. Expiry stops
    // the run down the same path as the backstop.
    run.idleClock = createIdleClock({
      idleMs: params.idleTimeoutMs,
      onExpire: () => {
        run.idleExpired = true;
        this.interruptRun(run);
        run.abortController.abort();
      },
    });
    // The per-unit caps (M01 toolCallTimeoutMs, M06 subagentTimeoutMs). Expiry ends
    // the run down the same path as the backstop; endRunTerminally() then closes
    // every subagent still open before the typed error.
    run.caps = createRunCaps({
      toolCallMs: params.toolCallTimeoutMs,
      subagentMs: params.subagentTimeoutMs,
      onExpire: (expiry) => {
        // A run already stopping (abort, timeoutMs, idle, hold cap) keeps the reason
        // it is stopping for.
        if (run.abortController.signal.aborted) return;
        run.capExpired = expiry;
        this.interruptRun(run);
        run.abortController.abort();
      },
    });

    // Materialize inline skills into a per-call tmpdir registered as a local
    // plugin. Cleanup runs in the finally below (covers normal completion,
    // SDK errors, and AbortController.abort()).
    let materialized: MaterializedSkills | undefined;
    if (params.skills?.length) {
      try {
        materialized = await materializeSkills(params.skills);
        const existing = (options as { plugins?: SdkPluginConfig[] }).plugins ?? [];
        (options as { plugins?: SdkPluginConfig[] }).plugins = [
          ...existing,
          { type: 'local', path: materialized.tmpRoot },
        ];
      } catch (err) {
        clearTimeout(timeoutId);
        this.forgetRun(run);
        yield { type: 'error', error: new AdapterInitError('claude-code', err), phase: 'init' };
        return;
      }
    }

    yield {
      type: 'adapter_ready',
      adapter: 'claude-code',
      // Redacts a copy: `options` itself is what the SDK receives, unchanged.
      sdkConfig: redactByOrigin({ options }, sdkConfigOrigins),
      ...(pathScope.requested ? { pathScope } : {}),
    };

    // Resolve attached images into Anthropic content blocks. query() accepts a
    // plain string or AsyncIterable<SDKUserMessage> — a string can't carry image
    // blocks, which is one of the reasons every run rides the channel path
    // (see the channel construction below).
    let imageBlocks: unknown[] | null = null;
    if (params.images?.length) {
      try {
        imageBlocks = await buildClaudeImageBlocks(params.images);
      } catch (err) {
        clearTimeout(timeoutId);
        this.forgetRun(run);
        await materialized?.cleanup().catch(() => {});
        yield { type: 'error', error: new AdapterInitError('claude-code', err), phase: 'init' };
        return;
      }
    }
    const seedContent: string | unknown[] = imageBlocks
      ? [{ type: 'text', text: params.prompt }, ...imageBlocks]
      : params.prompt;

    // EVERY run is driven through the input channel — not only streaming-input
    // ones. A plain string prompt makes the SDK mark the query single-turn and
    // call `transport.endInput()` at the first `result` ("First result received
    // for single-turn query, closing stdin"), which closes the CLI's stdin. The
    // CLI's control protocol rides that same stdin — hook callbacks (the
    // `AskUserQuestion` bridge included) on every run, and `canUseTool` too when
    // a user-input handler is wired (`onUserInput`, or `onElicitation` bridged
    // into it) and the CLI is spawned with `--permission-prompt-tool stdio`.
    // Once closed, a hook callback or user-input request raised after the
    // result — exactly what happens when the engine holds the session for
    // background work and then wakes the model — gets no host round-trip.
    // (The recorded "Tool permission request failed: Stream closed" signature
    // was measured while `canUseTool` carried the bridge and is pending
    // re-measurement with the hook bridge.) Feeding an iterable keeps that
    // decision ours, so the end-of-turn policy below (which honours in-flight
    // background work) actually governs. `streamingInput` still gates
    // pushMessage() alone; a one-shot run closes the channel at its result and
    // terminates exactly as it did with a string prompt. See M11/M17.
    const inputChannel: InputChannel = createInputChannel(buildUserMessage(seedContent));
    run.closeInputChannel = () => inputChannel.close();
    if (params.streamingInput) {
      run.pushHandler = (text: string, images?: ImageInput[]) => {
        if (inputChannel.closed) return false;
        // Build image blocks BEFORE enqueueing: a bad image throws here, leaving
        // nothing half-delivered. base64/url need no I/O; `file` is read sync so
        // enqueue stays atomic w.r.t. the end-of-turn close check (see below).
        const blocks = images?.length ? buildClaudeImageBlocksSync(images) : null;
        const content: string | unknown[] = blocks
          ? [{ type: 'text', text }, ...blocks]
          : text;
        inputChannel.enqueue(buildUserMessage(content));
        pendingPushEmits.push({ text, images, timestamp: Date.now() });
        // Wake the main loop so the user_message event is emitted promptly.
        userInputWaker?.();
        userInputWaker = null;
        return true;
      };
    }

    // --- Background-task session hold (M17) ---
    // The engine keeps the session alive past a turn's `result` while background
    // work is in flight, then wakes the model. The adapter must keep ITS side of
    // the transport open for that whole window: the CLI's control protocol (hook
    // callbacks — the AskUserQuestion bridge among them — on every run, plus
    // `canUseTool` when a user-input handler is wired: `onUserInput`, or
    // `onElicitation` bridged into it) is multiplexed onto the same stdin the
    // input channel feeds, so closing the channel at `result` leaves the woken
    // model unable to ask anything: its question gets no host round-trip; the
    // adapter sees no request and raises no error. What the model gets back was
    // recorded as a `Stream closed` tool result while `canUseTool` carried the
    // bridge, and is pending re-measurement with the hook bridge.
    //
    // WHETHER to hold: the engine offers a signal, but only half of one. The `Stop`
    // hook fires at every turn boundary carrying `background_tasks`, documented as
    // "lets hooks distinguish 'session is done' from 'session is paused waiting for
    // background work to wake it'". Measured on 0.3.153 (see A01), it lands ~3ms
    // BEFORE the `result` it belongs to and is exact when it says something IS
    // running — but NOT when it says nothing is: on the three-subagent shape it
    // reported `[]`, and the engine then held the session, woke the model 2ms after
    // that `result`, and ran another full turn. Subagent wake-ups are invisible to
    // the field. So it is read as a positive hold reason only, never as permission
    // to close; the adapter's own task tracking remains the fallback that catches
    // the subagent shape.
    //
    // HOW LONG to hold is ours to bound either way, because neither source says
    // whether the engine will ever come back — the two bounds and the rules that
    // decide between them live in ./claude-code.background-hold.ts.
    const capMs = msOption(config.claude_backgroundHoldCapMs, MAX_BACKGROUND_HOLD_MS);
    const hold = createBackgroundHold({
      registry: tasks,
      // The two bounds are opposite outcomes, not two flavours of one (see HoldExpiry).
      //
      //  - grace: everything settled and the engine went quiet. Close the channel,
      //    exactly where the pre-hold code closed it — the ordinary end of the run.
      //  - cap: the held work stopped making progress, but the CLI is still ALIVE.
      //    Closing the channel here is what produced the defect this release fixes:
      //    stdin is the only host→CLI control transport, so the session carried on
      //    with MCP, canUseTool, hooks and elicitation all silently dead, and the
      //    consumer saw nothing but `(<tool> completed with no output)` results.
      //    So end the run instead, down the same path abort() uses, and let the loop
      //    surface a typed AdapterBackgroundHoldExpiredError.
      onExpire: (reason) => {
        if (reason === 'grace') {
          // The ordinary end of the run — nothing can go idle any more.
          run.idleClock.dispose();
          run.caps.dispose();
          inputChannel.close();
          return;
        }
        backgroundHoldExpiredAfterMs = capMs;
        this.interruptRun(run);
        run.abortController.abort();
      },
      wake: () => {
        userInputWaker?.();
        userInputWaker = null;
      },
      graceMs: msOption(config.claude_backgroundGraceMs, BACKGROUND_WAKEUP_GRACE_MS),
      capMs,
    });

    /**
     * The most recent `Stop`-hook report, consumed and cleared by the next `result`.
     * `undefined` means "no report for this turn" — the hook has not fired, or the SDK
     * omits the field. A stale report is never reused: a turn that ends without the
     * hook firing must not inherit the previous turn's answer.
     */
    let stopHookTasks: { id: string; type?: string; description?: string }[] | undefined;

    // Additive w.r.t. anything already registered (the `claude_disallowBackgroundBash`
    // PreToolUse lever above, and project hooks the CLI merges in from settingSources).
    // The callback only observes — it returns `{continue: true}`, the no-op decision.
    {
      const existingHooks = (options.hooks ?? {}) as Record<string, unknown[]>;
      options.hooks = {
        ...existingHooks,
        Stop: [
          ...(existingHooks.Stop ?? []),
          {
            hooks: [
              async (input: unknown) => {
                const reported = (input as { background_tasks?: unknown }).background_tasks;
                // An absent field is an SDK that does not report this at all; an empty
                // one is a report that carries no weight (see above). Either way the
                // fallback decides, so only a non-empty list is worth keeping.
                if (Array.isArray(reported) && reported.length > 0) {
                  stopHookTasks = reported as typeof stopHookTasks;
                }
                return { continue: true };
              },
            ],
          },
        ],
      } as Options['hooks'];
    }

    // `PostCompact` — the preferred source of a `compact` event's `summary` (A01 Event
    // mapping). Registered additively, on the `Stop` pattern above: existing
    // `PostCompact` entries, the `PreToolUse` gates and the project hooks the CLI
    // merges from settingSources all stay. The callback only observes — it records the
    // summary for its compaction and returns `{continue: true}`. `PreCompact` is
    // deliberately NOT registered: `trigger` comes from the boundary frame.
    //
    // The hook and the boundary frame are not ordered: a hook is paired with the
    // boundary of the same ordinal. A hook ahead of its boundary is kept until the
    // boundary arrives; one behind it lands on the held-back `compact`, which is then
    // emitted at once (the loop is woken for it); one whose `compact` was already
    // emitted is dropped. A subagent's hook (it carries `agent_id`) is not the main
    // session's compaction and is ignored.
    {
      const existingHooks = (options.hooks ?? {}) as Record<string, unknown[]>;
      options.hooks = {
        ...existingHooks,
        PostCompact: [
          ...(existingHooks.PostCompact ?? []),
          {
            hooks: [
              async (input: unknown) => {
                const agentId = (input as { agent_id?: unknown } | null)?.agent_id;
                if (typeof agentId === 'string' && agentId.length > 0) return { continue: true };
                postCompactHookCount += 1;
                const index = postCompactHookCount;
                const summary = compactSummaryFromHookInput(input);
                if (index > compactBoundaryCount) {
                  earlyHookSummary = { index, summary };
                } else if (pendingCompact && pendingCompact.index === index && summary !== undefined) {
                  pendingCompact.hookSummary = summary;
                  userInputWaker?.();
                  userInputWaker = null;
                }
                return { continue: true };
              },
            ],
          },
        ],
      } as Options['hooks'];
    }

    // One SDK-type MCP server instance per run. Claimed as late as possible — right
    // before the CLI is spawned — so every earlier failure path exits without a claim
    // to unwind; from here on the finally below owns the release. A reuse therefore
    // fails at init, naming the server, instead of surfacing later as tool calls that
    // silently come back empty. See src/mcp.ts.
    const mcpClaim = claimSdkMcpInstances(registeredMcpServers);
    if (!mcpClaim.ok) {
      clearTimeout(timeoutId);
      this.forgetRun(run);
      await materialized?.cleanup().catch(() => {});
      yield {
        type: 'error',
        error: mcpInstanceReuseError('claude-code', mcpClaim.conflictingServer),
        phase: 'init',
      };
      return;
    }
    const claimedMcpInstances = mcpClaim.claimed;
    // Also recorded on the run, so the outer registration owner can release it even
    // when the consumer abandons this generator mid-run (see `execute`).
    run.claimedMcpInstances = claimedMcpInstances;

    let q: Query;
    try {
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      const versionCheck = checkPeerSdkVersion('@anthropic-ai/claude-agent-sdk');
      if (versionCheck.status === 'mismatch') {
        clearTimeout(timeoutId);
        this.forgetRun(run);
        releaseSdkMcpInstances(claimedMcpInstances);
        await materialized?.cleanup().catch(() => {});
        yield {
          type: 'error',
          error: new AdapterInitError('claude-code', new Error(versionCheck.message)),
          phase: 'init',
        };
        return;
      }
      if (versionCheck.status === 'undeterminable') {
        yield { type: 'warning', message: versionCheck.message! };
      }
      q = query({
        prompt: inputChannel.iterable,
        options,
      });
      run.activeQuery = q;
    } catch (err) {
      clearTimeout(timeoutId);
      this.forgetRun(run);
      releaseSdkMcpInstances(claimedMcpInstances);
      await materialized?.cleanup().catch(() => {});
      yield { type: 'error', error: new AdapterInitError('claude-code', err), phase: 'init' };
      return;
    }

    try {
      const sdkIterator = q[Symbol.asyncIterator]();
      let pendingNext: Promise<IteratorResult<SDKMessage>> | null = null;

      // Main loop: race between SDK messages and pending user-input requests.
      loop: while (true) {
        // A held-back compaction whose `PostCompact` summary has arrived is complete:
        // emit it now rather than waiting for the next frame.
        if (pendingCompact?.hookSummary !== undefined) yield* flushPendingCompact();
        // Drain pending user-input requests first. Each one yields a UnifiedEvent,
        // awaits the consumer handler, then resolves the SDK-side promise.
        while (pendingUserInputs.length > 0) {
          const pending = pendingUserInputs.shift()!;
          drainingUserInput = pending;
          yield { type: 'user_input_request', request: pending.req };
          // Backwards-compat: also yield the legacy elicitation_request event.
          if (pending.kind === 'mcp-elicitation') {
            yield {
              type: 'elicitation_request',
              elicitationId: pending.legacy.elicitationId,
              source: pending.legacy.source,
              message: pending.legacy.message,
              requestedSchema: pending.legacy.requestedSchema,
              mode: pending.legacy.mode,
              url: pending.legacy.url,
            };
          }
          if (!effectiveUserInputHandler) {
            // Defensive: bridges are only registered when a handler exists.
            settleUnanswered(pending, 'decline');
            drainingUserInput = null;
            run.idleClock.end(`uin:${pending.req.requestId}`);
            run.caps.inputAnswered(pending.req.requestId);
            continue;
          }
          try {
            // Race the consumer's handler against abort. A host that answers
            // from a UI resolves this promise only when a human replies — which
            // may be never — so awaiting it bare makes abort()/timeoutMs
            // unenforceable and parks the run (and its SDK subprocess) forever.
            // See M13.
            // An unanswered request is outstanding work — a human being slow, not an
            // engine gone quiet — so the idle clock stops until it is answered.
            const inputKey = `uin:${pending.req.requestId}`;
            run.idleClock.begin(inputKey);
            const outcome = await Promise.race([
              effectiveUserInputHandler(pending.req).then((res) => ({ kind: 'answer' as const, res })),
              abortPromise.then(() => ({ kind: 'abort' as const })),
            ]).finally(() => {
              run.idleClock.end(inputKey);
              // Calls suspended under the request are armed again (full value) once
              // nothing is left unanswered.
              run.caps.inputAnswered(pending.req.requestId);
            });
            if (outcome.kind === 'abort') {
              // Settle the SDK-side promise so the callback doesn't leak, and
              // cancel everything still queued behind it.
              settleUnanswered(pending, 'cancel');
              drainingUserInput = null;
              yield* endRunTerminally();
              return;
            }
            const res = outcome.res;
            if (pending.kind === 'model-tool') {
              pending.resolveResponse(res);
            } else {
              // Translate UserInputResponse → ElicitationResponse for the SDK callback.
              pending.resolveResponse({
                action: res.action,
                content:
                  res.action === 'accept' && res.answers && res.answers[0]?.[0]
                    ? safeParseJson(res.answers[0][0])
                    : undefined,
              });
            }
            drainingUserInput = null;
          } catch (err) {
            settleUnanswered(pending, 'cancel');
            drainingUserInput = null;
            yield { type: 'error', error: err instanceof Error ? err : new Error(String(err)), phase: 'runtime' };
          }
        }

        // Drain accepted mid-turn pushes: emit a user_message event for each
        // (the SDKUserMessage is already queued on the input channel; the SDK
        // picks it up at the next turn boundary).
        while (pendingPushEmits.length > 0) {
          const m = pendingPushEmits.shift()!;
          yield {
            type: 'user_message',
            text: m.text,
            ...(m.images?.length ? { images: m.images } : {}),
            timestamp: m.timestamp,
          };
        }

        if (!pendingNext) pendingNext = sdkIterator.next();

        // Race SDK's next message vs. a wake-up from the user-input bridge vs.
        // abort — the last one matters when the SDK has gone quiet (a held
        // session waiting on background work that will never settle).
        const wake = new Promise<'wake'>((resolve) => {
          userInputWaker = () => resolve('wake');
        });
        const winner = await Promise.race([
          pendingNext.then((r) => ({ kind: 'sdk' as const, value: r })),
          wake.then(() => ({ kind: 'wake' as const })),
          abortPromise.then(() => ({ kind: 'abort' as const })),
        ]);
        userInputWaker = null;

        if (winner.kind === 'wake') {
          // Loop back to drain block without consuming pendingNext.
          continue;
        }

        if (winner.kind === 'abort') {
          yield* endRunTerminally();
          return;
        }

        pendingNext = null;
        if (winner.value.done) break loop;
        const event = winner.value.value;
        // Session is demonstrably alive — re-decide which bound applies, if any.
        // Runs BEFORE the switch, so state this message is about to change (a task
        // settling, say) is re-evaluated by that branch's own hold.touch() call.
        hold.touch(event);
        // The engine took the wake-up: the hold has released, and the continuation
        // turn is ordinary engine work the idle clock governs again.
        if (isMainModelActivity(event)) run.idleClock.end(HOLD_IDLE_KEY);

        if (run.abortController.signal.aborted) {
          yield* endRunTerminally();
          return;
        }

        // A `system` `init` arriving mid-run (the engine re-announcing its session, as
        // in a `/compact` turn) changes no reported state: once the run knows its
        // session, a later init does not move it (A01 Event mapping, M14).
        const isLateSystemInit =
          event.type === 'system' &&
          (event as Record<string, unknown>).subtype === 'init' &&
          sessionId !== undefined;
        if (!isLateSystemInit) {
          sessionId = (event as Record<string, unknown>).session_id as string | undefined ?? sessionId;
        }

        // A frame that shows the held-back compaction's summary will not come (model
        // output, a tool event, the `result`, the next compaction): the `compact` goes
        // out first, without a summary if none came, so it lands before this frame's
        // own events. A synthetic summary still waiting for its boundary is stale now.
        if (endsCompactionWindow(event as Record<string, unknown>)) {
          yield* flushPendingCompact();
          if ((event as Record<string, unknown>).subtype !== 'compact_boundary') earlySyntheticSummary = undefined;
        }

        switch (event.type) {
          case 'stream_event': {
            const streamEvent = event.event as unknown as Record<string, unknown>;
            const parentToolUseId = event.parent_tool_use_id ?? undefined;
            const isSubagent = parentToolUseId != null;
            const subagentTaskId = parentToolUseId
              ? subagentTaskIdByParentToolUseId.get(parentToolUseId)
              : undefined;

            // Call tracking for `contextSize` (M08, A01 Frames to calls). Subagent
            // stream events do not count. No UnifiedEvent is emitted for either.
            if (!isSubagent && streamEvent.type === 'message_start') {
              const message = streamEvent.message;
              const id =
                message && typeof message === 'object'
                  ? (message as Record<string, unknown>).id
                  : undefined;
              if (typeof id === 'string' && id.length > 0) {
                mainCallEntry(id);
                latestMainCallId = id;
              }
            } else if (!isSubagent && streamEvent.type === 'message_delta') {
              // Belongs to the latest main-session `message_start`; the last one wins.
              // Only `usage.output_tokens` is read; a non-number leaves it unset.
              const usage = streamEvent.usage;
              const outputTokens =
                usage && typeof usage === 'object'
                  ? (usage as Record<string, unknown>).output_tokens
                  : undefined;
              if (latestMainCallId !== undefined && typeof outputTokens === 'number' && Number.isFinite(outputTokens)) {
                mainCallEntry(latestMainCallId).outputTokens = outputTokens;
              }
            }

            if (streamEvent.type === 'content_block_delta') {
              const delta = streamEvent.delta as Record<string, unknown>;
              if (delta.type === 'text_delta') {
                yield { type: 'text_delta', text: delta.text as string, isSubagent, subagentTaskId };
              } else if (delta.type === 'thinking_delta') {
                yield { type: 'thinking', text: delta.thinking as string, isSubagent, subagentTaskId };
              }
            }
            break;
          }

          case 'assistant': {
            const normalized = normalizeAssistantMessage(event);
            const parentToolUseId = event.parent_tool_use_id ?? undefined;
            const isSubagent = parentToolUseId != null;
            // The input side of the main-session call with this `message.id` (M08, A01
            // Frames to calls), whether or not its `message_start` came first. Read
            // defensively: a frame without an id or an object `message.usage` is skipped.
            if (!isSubagent) {
              const message = (event as Record<string, unknown>).message;
              if (message && typeof message === 'object') {
                const id = (message as Record<string, unknown>).id;
                const callUsage = normalizeClaudeUsage((message as Record<string, unknown>).usage);
                if (callUsage && typeof id === 'string' && id.length > 0) {
                  mainCallEntry(id).input = callUsage;
                }
              }
            }
            const subagentTaskId = parentToolUseId
              ? subagentTaskIdByParentToolUseId.get(parentToolUseId)
              : undefined;

            // Replace task-tracking `toolUse` blocks with unified `todoList`
            // blocks in-place so rawMessages and the assistant_message event
            // both carry the normalized shape. TodoWrite replaces the whole
            // snapshot. The newer TaskCreate/TaskGet/TaskUpdate/TaskList family
            // merges per-item instead — but TaskGet/TaskList carry no writable
            // field (mergeTaskToolInputIntoSnapshot returns undefined), so
            // those blocks are deliberately left untouched: their tool_use and
            // matching tool_result stay visible since the real answer for
            // those two read verbs lives in the tool_result, not this input.
            const unmergeableTaskWarnings: string[] = [];
            // Warn ONCE per distinct lost shape: a model that consistently emits an
            // unhandled spelling would otherwise drown the side-band in one warning
            // per call (cf. the unknownSubagentStatusWarned latch above).
            const warnUnmergeableTask = (toolName: string, input: Record<string, unknown>): void => {
              const keys = Object.keys(input).sort();
              if (!keys.some((key) => !TASK_NON_TODO_INPUT_KEYS.has(key))) return;
              const shape = `${toolName}(${keys.join(',')})`;
              if (warnedUnmergeableTaskShapes.has(shape)) return;
              warnedUnmergeableTaskShapes.add(shape);
              unmergeableTaskWarnings.push(
                `claude-code emitted a ${toolName} this adapter could not merge into the ` +
                  `todo snapshot (input keys: ${keys.length > 0 ? keys.join(', ') : '<none>'}). ` +
                  `That task-list update is lost — the list will not advance for it. This is a ` +
                  `drift signal: the model is using a field spelling the merge gate does not ` +
                  `accept yet (M16).`,
              );
            };
            for (let i = 0; i < normalized.content.length; i++) {
              const block = normalized.content[i];
              if (block.type !== 'toolUse') continue;

              let items: TodoItem[] | undefined;
              if (block.toolName === 'TodoWrite') {
                items = todoItemsFromTodoWriteInput(block.input);
                // TodoWrite REPLACES the snapshot wholesale, so an unreadable `todos`
                // would not merely fail to advance the list — it would blank it. An
                // empty list the model actually sent is a legitimate clear; a `todos`
                // that is neither an array nor a JSON array of one is lost state, so
                // the old snapshot is kept and the loss is reported (M16).
                if (items.length === 0 && readTaskItemArray(block.input.todos) === undefined) {
                  warnUnmergeableTask(block.toolName, block.input);
                  items = undefined;
                }
              } else if (CLAUDE_CODE_TASK_TRACKING_TOOLS.includes(block.toolName)) {
                // Last-resort reconciliation (M16): an update naming an id we never
                // saw assigned, with exactly one create still unaccounted for, can
                // only be that create. Recovers the alias when the tool_result prose
                // did not yield one. Two or more outstanding is ambiguous, so it is
                // left alone rather than guessed — a wrong alias corrupts a real item,
                // where no alias merely appends a stray one.
                const updateId =
                  typeof block.input.taskId === 'string'
                    ? block.input.taskId
                    : typeof block.input.id === 'string'
                      ? block.input.id
                      : undefined;
                if (
                  updateId !== undefined &&
                  !serverTaskIdToToolUseId.has(updateId) &&
                  unresolvedTaskCreateItemIds.length === 1 &&
                  !(lastTodoSnapshot ?? []).some((item) => item.id === updateId)
                ) {
                  serverTaskIdToToolUseId.set(updateId, unresolvedTaskCreateItemIds.shift()!);
                }
                items = mergeTaskToolInputIntoSnapshot(
                  lastTodoSnapshot ?? [],
                  block.toolUseId,
                  block.input,
                  serverTaskIdToToolUseId,
                );
                // A write we could not merge is LOST STATE, not a read with its
                // answer elsewhere: TaskGet/TaskList legitimately merge nothing,
                // but a dropped TaskCreate/TaskUpdate leaves the consumer with a
                // list that silently stops advancing. Say so on the side-band —
                // before this, the only symptom was an empty list (M16).
                if (items === undefined && CLAUDE_CODE_TASK_WRITE_TOOLS.includes(block.toolName)) {
                  warnUnmergeableTask(block.toolName, block.input);
                }
              }
              if (items === undefined) continue;

              // A create's engine-assigned id arrives in its tool_result; remember
              // which tool_use to read it back for (see the suppression filter).
              if (block.toolName === 'TaskCreate') {
                taskCreateToolUseIds.add(block.toolUseId);
                // A batch create owns several snapshot items at once. Remember which,
                // in order, so its tool_result's N ids can be mapped onto them; a
                // single create owns exactly the one id the merge resolved.
                const batchIds = items
                  .filter((item) => item.id.startsWith(`${block.toolUseId}#`))
                  .map((item) => item.id);
                createdTaskItemIdsByToolUseId.set(
                  block.toolUseId,
                  batchIds.length > 0
                    ? { itemIds: batchIds, batch: true }
                    : {
                        itemIds: [
                          resolveTaskItemId(block.toolUseId, block.input, serverTaskIdToToolUseId),
                        ],
                        batch: false,
                      },
                );
              }
              pendingTodoToolUseIds.add(block.toolUseId);
              lastTodoSnapshot = items;
              normalized.content[i] = { type: 'todoList', items };
            }

            rawMessages.push(normalized);

            for (const message of unmergeableTaskWarnings) {
              yield { type: 'warning', message };
            }

            for (const block of normalized.content) {
              if (block.type === 'toolUse') {
                yield {
                  type: 'tool_use',
                  toolName: block.toolName,
                  toolUseId: block.toolUseId,
                  input: block.input,
                  isSubagent,
                  subagentTaskId,
                };
              } else if (block.type === 'todoList') {
                yield {
                  type: 'todo_list_updated',
                  items: block.items,
                  source: 'model-tool',
                  isSubagent,
                  subagentTaskId,
                };
              }
            }

            yield { type: 'assistant_message', message: normalized };
            break;
          }

          case 'user': {
            const userMsg = event as Record<string, unknown>;
            // Compaction frames (synthetic summary, replayed local-command output)
            // are not conversation: no tool_result or other event, and never into
            // rawMessages, whatever their content form. Checked before any
            // tool_result mapping and before the push below. The synthetic frame's
            // text stays readable through `syntheticUserFrameText` for the summary
            // fallback of the compaction mapping.
            if (isCompactionUserFrame(userMsg)) {
              // The synthetic summary frame is the fallback source of a `compact`'s
              // `summary` (main session only); it may arrive before or after its boundary.
              const syntheticText =
                userMsg.parent_tool_use_id == null ? syntheticUserFrameText(userMsg) : undefined;
              const syntheticSummary = syntheticText !== undefined ? cleanCompactSummary(syntheticText) : undefined;
              if (syntheticSummary !== undefined) {
                if (pendingCompact) {
                  pendingCompact.syntheticSummary ??= syntheticSummary;
                } else {
                  earlySyntheticSummary = syntheticSummary;
                }
              }
              break;
            }
            const parentToolUseId = (userMsg.parent_tool_use_id as string | undefined) ?? undefined;
            const isSubagent = parentToolUseId != null;
            const subagentTaskId = parentToolUseId
              ? subagentTaskIdByParentToolUseId.get(parentToolUseId)
              : undefined;
            const message = userMsg.message as Record<string, unknown>;
            if (message && Array.isArray(message.content)) {
              const rawContent = normalizeContentBlocks(message.content);
              // Strip tool_result blocks that correspond to a task-tracking
              // tool_use we already projected as `todo_list_updated`. That
              // tool_result payload is redundant and would leak the raw
              // TodoWrite/TaskCreate/etc. shape back into rawMessages / the
              // event stream.
              const content = rawContent.filter((block) => {
                if (block.type === 'toolResult' && pendingTodoToolUseIds.has(block.toolUseId)) {
                  // One thing in the payload is NOT redundant: the id the engine
                  // assigned to a freshly created task ("Task #1 created
                  // successfully: …"). Every later TaskUpdate keys on it, so
                  // without this the update would append a second, blank-titled
                  // item and the real one would never change status (M16).
                  if (taskCreateToolUseIds.delete(block.toolUseId)) {
                    const created = createdTaskItemIdsByToolUseId.get(block.toolUseId);
                    createdTaskItemIdsByToolUseId.delete(block.toolUseId);
                    if (created?.batch) {
                      const batchItemIds = created.itemIds;
                      // A batch announces N ids for N items; the only mapping on offer
                      // is positional, and it is only trustworthy when the counts agree.
                      // A partial or over-long list is ambiguous, and a wrong alias
                      // corrupts a real item where a missing one merely appends a stray
                      // — so those fall back to the unresolved queue (M16).
                      const assignedIds = extractAssignedTaskIds(String(block.content ?? ''));
                      if (assignedIds.length === batchItemIds.length) {
                        assignedIds.forEach((assignedId, index) => {
                          serverTaskIdToToolUseId.set(assignedId, batchItemIds[index]);
                        });
                      } else {
                        unresolvedTaskCreateItemIds.push(...batchItemIds);
                        if (debugUsage()) {
                          console.error(
                            '[agent-adapters claude-code] batch TaskCreate tool_result named ' +
                              `${assignedIds.length} id(s) for ${batchItemIds.length} item(s); ` +
                              'leaving the batch unaliased rather than guessing (M16)',
                            { toolUseId: block.toolUseId, content: block.content },
                          );
                        }
                      }
                      pendingTodoToolUseIds.delete(block.toolUseId);
                      return false;
                    }
                    const assigned = extractAssignedTaskId(String(block.content ?? ''));
                    if (assigned) {
                      serverTaskIdToToolUseId.set(assigned, created?.itemIds[0] ?? block.toolUseId);
                    } else {
                      // Nothing matched the prose. Remember which TaskCreate is
                      // outstanding so the next unknown TaskUpdate id can still be
                      // reconciled positionally — see unresolvedTaskCreateItemIds.
                      unresolvedTaskCreateItemIds.push(created?.itemIds[0] ?? block.toolUseId);
                      if (debugUsage()) {
                        console.error(
                          '[agent-adapters claude-code] TaskCreate tool_result did not name an ' +
                            'assigned id; falling back to positional aliasing (M16)',
                          { toolUseId: block.toolUseId, content: block.content },
                        );
                      }
                    }
                  }
                  pendingTodoToolUseIds.delete(block.toolUseId);
                  return false;
                }
                return true;
              });

              if (content.length === 0) break;

              const normalized: NormalizedMessage = {
                role: 'user',
                content,
                timestamp: new Date().toISOString(),
                native: event,
              };
              rawMessages.push(normalized);

              for (const block of normalized.content) {
                if (block.type === 'toolResult') {
                  // A bridged AskUserQuestion (answered, declined or cancelled) comes
                  // back from the engine flagged as an error, because the answer rides
                  // the adapter's own hook deny. It is not a tool failure, so the unified
                  // event omits `isError` entirely — absent, not `false` (M01/A01 L1).
                  // Every other tool_result, the errored subagentsExclusive refusal
                  // included, keeps the engine's flag.
                  //
                  // Deliberate: the `toolResult` block kept in `rawMessages` retains the
                  // native `is_error` flag. rawMessages is the engine-faithful transcript
                  // (it also carries `native`), and the spec states the obligation for
                  // the unified `tool_result` event only.
                  const bridged = bridgeAnsweredToolUseIds.delete(block.toolUseId);
                  // Re-entry attribution: a SendMessage that ended in an errored
                  // tool_result (a refusal later than the gate, e.g. the permission
                  // stage, included) caused no cycle, so its pending entry goes — a
                  // resumption arriving after this result never carries its id.
                  if (block.isError === true) removePendingSend(block.toolUseId);
                  yield {
                    type: 'tool_result',
                    toolUseId: block.toolUseId,
                    summary: block.content,
                    isSubagent,
                    ...(bridged ? {} : { isError: block.isError }),
                    subagentTaskId,
                  };
                }
              }
            }
            break;
          }

          case 'tool_use_summary': {
            const parentToolUseId = ((event as Record<string, unknown>).parent_tool_use_id as string | undefined) ?? undefined;
            const isSubagent = parentToolUseId != null;
            const subagentTaskId = parentToolUseId
              ? subagentTaskIdByParentToolUseId.get(parentToolUseId)
              : undefined;
            yield {
              type: 'tool_result',
              toolUseId: event.preceding_tool_use_ids?.[0] ?? 'unknown',
              summary: event.summary,
              isSubagent,
              subagentTaskId,
            };
            break;
          }

          case 'system': {
            const subtype = (event as Record<string, unknown>).subtype as string;
            if (subtype === 'init') {
              // Session announcement. `adapter_ready` is emitted once, before
              // `query()`; an init — the first or one re-announced mid-run in a
              // `/compact` turn — yields no event (M14: exactly one adapter_ready).
            } else if (subtype === 'status') {
              // `compacting` announces a compaction; `compact_result: 'failed'` reports
              // its failure (never an `error` event, at most one per compaction); any
              // other status yields nothing.
              const e = event as Record<string, unknown>;
              if (e.compact_result === 'failed') {
                compactTurn.failedSeen = true;
                // The failure closes the compaction.
                compactionOpen = false;
                if (!compactFailedEmitted) {
                  compactFailedEmitted = true;
                  const error =
                    typeof e.compact_error === 'string' && e.compact_error.length > 0 ? e.compact_error : undefined;
                  yield { type: 'compact_failed', ...(error !== undefined ? { error } : {}) };
                }
              } else if (e.status === 'compacting') {
                // Only the first `compacting` of a compaction opens it; a repeat while
                // it is open yields nothing. `status: null` with
                // `compact_result: 'success'` falls through below and closes nothing:
                // the `compact_boundary` that follows it does.
                if (!compactionOpen) {
                  compactionOpen = true;
                  compactFailedEmitted = false;
                  yield { type: 'compact_started' };
                }
              }
            } else if (subtype === 'task_started') {
              const e = event as Record<string, unknown>;
              const taskId = e.task_id as string;
              const toolUseId = (e.tool_use_id as string) ?? '';
              const description = (e.description as string) ?? '';
              if (isTeammateTaskType(e.task_type)) {
                // A teammate is not a subagent (M06): this run did not spawn it, so
                // nothing reaches the unified stream and the hold does not track it.
                // Later frames for the id are dropped via `teammateTaskIds`.
                teammateTaskIds.add(taskId);
                break;
              }
              // Re-entry: the model continued a backgrounded subagent with
              // `SendMessage`. The SDK re-uses the `task_id`; `tool_use_id` is the
              // SendMessage call when the helper had settled, but the SPAWN's id when
              // the SDK queued the message for a still-running helper (A01 L7, finding
              // (w)) — see the attribution just before `subagent_started` below.
              // `task_started` carries no marker of its own, so `resumed` is derived
              // from "this id has been seen before".
              const isReentry = tasks.kind(taskId) !== undefined;
              // Still in flight = the previous cycle has not been notified yet.
              const previousCycleOpen = isReentry && tasks.inFlight.has(taskId);
              const previousPatchedStatus = patchedStatusById.get(taskId);
              const kind = tasks.start(taskId, e.task_type, description);
              // `hold.touch` ran above, BEFORE the registry knew the id was live
              // again — so if everything had settled it re-armed grace inside this
              // new cycle. Touch again now the id is back in flight: that parks on
              // the long bound (grace disarmed); the cap is re-armed just below.
              hold.touch(event);
              // The spec's re-entry rule: a finished task seen starting again re-arms
              // BOTH bounds (touch above re-decided grace). A task still running in
              // its previous cycle is no re-entry of a finished one.
              if (isReentry && !(previousCycleOpen && previousPatchedStatus === undefined)) {
                hold.rearmCap();
              }
              if (kind.isBackground && suppressedTaskTypes.has(kind.taskType)) {
                // This kind's starting tool is denied (M17 L2: `shell` takes
                // 'shell'/'monitor', `orchestration` takes 'workflow'), so for this
                // run the kind does not exist — a skip, not a degradation to
                // report — and nothing is emitted for it, exactly as on an adapter
                // whose SDK cannot background work. Falling through to the
                // subagent branch would mislabel it.
              } else if (kind.isBackground) {
                // Routed into a tracked unit's lifecycle family — background_task_*
                // here, subagent_* below. Those two families, and nothing else,
                // re-arm the hold cap (M17).
                hold.rearmCap();
                yield {
                  type: 'background_task_started',
                  taskId,
                  taskType: kind.taskType,
                  description,
                };
              } else {
                // ADDITIVE on re-entry: the resumed agent's messages keep the ORIGINAL
                // spawn's `parent_tool_use_id`, so that key must survive; the
                // SendMessage id is added beside it, not in place of it.
                if (toolUseId) subagentTaskIdByParentToolUseId.set(toolUseId, taskId);
                ownTaskIds.add(taskId);
                if (previousCycleOpen && previousPatchedStatus === undefined) {
                  // Re-entered while the previous cycle is still RUNNING (no finished
                  // patch): there is no cycle boundary to report — the open cycle simply
                  // continues. Emitting a start here would nest two pairs.
                  break;
                }
                if (previousCycleOpen) {
                  // Patched finished, not yet notified. Pairs sequence and never nest,
                  // so close the previous cycle NOW with the status the engine patched,
                  // and swallow its notification if it lands late (see task_notification).
                  yield {
                    type: 'subagent_completed',
                    taskId,
                    status: mapSubagentStatus(previousPatchedStatus, SDK_TASK_STATUS_MAP).status,
                  };
                  patchedStatusById.delete(taskId);
                  staleNotificationOwed.set(taskId, cycleToolUseIdById.get(taskId) ?? '');
                }
                cycleToolUseIdById.set(taskId, toolUseId);
                // Re-entry attribution (A01): only the EMITTED `toolUseId` may differ from
                // the raw SDK id. Routing above (`subagentTaskIdByParentToolUseId`,
                // `cycleToolUseIdById`, `staleNotificationOwed`) keeps the raw id. The
                // still-running `break` above emits nothing and leaves the pending list.
                let emittedToolUseId = toolUseId;
                if (!isReentry) {
                  // First start: the raw id IS the spawn id; the pending list is not read.
                  spawnToolUseIdByTaskId.set(taskId, toolUseId);
                  const spawnName = toolUseId ? spawnNameByAgentCallId.get(toolUseId) : undefined;
                  if (spawnName !== undefined) {
                    const named = taskIdsBySpawnName.get(spawnName);
                    if (named) named.add(taskId);
                    else taskIdsBySpawnName.set(spawnName, new Set([taskId]));
                  }
                } else {
                  const attributed = attributeResumedSubagentToolUseId(
                    toolUseId,
                    e.prompt,
                    spawnToolUseIdByTaskId.get(taskId),
                    pendingSendsByTaskId.get(taskId) ?? [],
                  );
                  emittedToolUseId = attributed.toolUseId;
                  if (attributed.pending.length > 0) {
                    pendingSendsByTaskId.set(taskId, [...attributed.pending]);
                  } else {
                    pendingSendsByTaskId.delete(taskId);
                  }
                }
                // A tracked subagent's `subagent_started` — first or `resumed: true` —
                // re-arms the hold cap exactly as a background task's start does (M17):
                // the cap measures silence from ANY unit the hold waits on. The still-
                // running re-entry above emits no subagent_* event, so it does not.
                hold.rearmCap();
                yield {
                  type: 'subagent_started',
                  taskId,
                  description,
                  toolUseId: emittedToolUseId,
                  ...(isReentry ? { resumed: true } : {}),
                };
              }
            } else if (subtype === 'task_progress') {
              const e = event as Record<string, unknown>;
              const taskId = e.task_id as string;
              const kind = tasks.kind(taskId);
              if (teammateTaskIds.has(taskId)) {
                // Teammate — see task_started above.
              } else if (kind?.isBackground && suppressedTaskTypes.has(kind.taskType)) {
                // See task_started above — this kind is suppressed.
              } else if (kind?.isBackground) {
                hold.rearmCap();
                yield {
                  type: 'background_task_progress',
                  taskId,
                  taskType: kind.taskType,
                  description: e.description as string | undefined,
                  ...(e.status ? { status: e.status as string } : {}),
                  ...(e.output_file ? { outputFile: e.output_file as string } : {}),
                };
              } else {
                // Only a subagent the hold tracks (started, not yet settled) moves the
                // cap — a progress frame for an id we never saw start is not a unit
                // the hold is waiting on.
                if (tasks.inFlight.has(taskId)) hold.rearmCap();
                yield {
                  type: 'subagent_progress',
                  taskId,
                  description: e.description as string,
                  lastToolName: e.last_tool_name as string | undefined,
                };
              }
            } else if (subtype === 'task_notification') {
              const e = event as Record<string, unknown>;
              const taskId = e.task_id as string;
              const kind = tasks.kind(taskId);
              if (teammateTaskIds.has(taskId)) {
                // Teammate — see task_started above. Never settled: the registry never
                // started it, and a settle would count as "touched a task" and hold the run.
                break;
              }
              const staleToolUseId = staleNotificationOwed.get(taskId);
              if (staleToolUseId !== undefined) {
                const notifiedToolUseId = e.tool_use_id as string | undefined;
                // Matched by `tool_use_id` when both sides carry one; otherwise the first
                // notification after re-entry is taken as the stale one — a missed live
                // notification is closed by termination synthesis, whereas letting a stale
                // one through would close the live cycle twice.
                const isStale =
                  staleToolUseId && notifiedToolUseId ? notifiedToolUseId === staleToolUseId : true;
                if (isStale) {
                  // The PREVIOUS cycle's late notification: that cycle was already closed
                  // at re-entry. Settling here would report the live cycle's completion
                  // with the old cycle's result, or drop a running task from the tracked
                  // set and arm grace under it.
                  staleNotificationOwed.delete(taskId);
                  hold.touch(event);
                  break;
                }
              }
              // Read BEFORE settling: whether this notification closes a unit the hold
              // was tracking decides whether it may re-arm the cap below.
              const wasTracked = tasks.inFlight.has(taskId);
              patchedStatusById.delete(taskId);
              tasks.settle(taskId);
              if (kind?.isBackground && suppressedTaskTypes.has(kind.taskType)) {
                // See task_started above — this kind is suppressed.
              } else if (kind?.isBackground) {
                hold.rearmCap();
                yield {
                  type: 'background_task_completed',
                  taskId,
                  taskType: kind.taskType,
                  status: e.status as string,
                  ...(e.output_file ? { outputFile: e.output_file as string } : {}),
                  summary: e.summary as string | undefined,
                  usage: normalizeClaudeUsage(e.usage),
                };
              } else {
                // A tracked subagent's `subagent_completed` re-arms the cap (M17).
                if (wasTracked) hold.rearmCap();
                // MAP, never forward. `task_notification.status` is a closed union on
                // the pinned SDK (`completed | failed | stopped`), but the sibling
                // `task_updated.patch.status` channel below already shows a wider
                // engine vocabulary (`cancelled`/`canceled`) — so a peer-SDK bump
                // inside the declared range could widen this one to match, and the
                // unified surface must not inherit whatever the SDK happens to spell.
                const mapped = mapSubagentStatus(e.status, SDK_TASK_STATUS_MAP);
                if (mapped.warn && !unknownSubagentStatusWarned) {
                  unknownSubagentStatusWarned = true;
                  yield {
                    type: 'warning',
                    message:
                      `claude-code reported an unrecognized subagent status ${JSON.stringify(e.status)}; ` +
                      `reported as 'failed' because claiming success is the unsafe direction. This is a ` +
                      `drift signal — the SDK pin's declared statuses no longer cover what it emits.`,
                  };
                }
                yield {
                  type: 'subagent_completed',
                  taskId,
                  status: mapped.status,
                  summary: e.summary as string | undefined,
                  // Per-subagent total (sum across the subagent's turns).
                  usage: normalizeClaudeUsage(e.usage),
                };
              }
              // The in-flight set just shrank, so the bound may have changed from the
              // long cap to the short grace — re-park on whichever now applies.
              hold.touch(event);
            } else if (subtype === 'task_updated') {
              // The engine's own "this task finished" patch, which arrives BEFORE
              // the corresponding notification (observed live). No event of its own
              // — the lifecycle families already cover start/progress/completion —
              // but it is what distinguishes "still working" from "done, wake-up
              // pending", and so which of the two hold bounds applies.
              const e = event as Record<string, unknown>;
              const taskId = e.task_id as string;
              const status = (e.patch as Record<string, unknown> | undefined)?.status;
              if (teammateTaskIds.has(taskId)) {
                // Teammate — see task_started above. The hold does not track it.
              } else if (typeof status === 'string' && /^(completed|failed|stopped|cancell?ed)$/.test(status)) {
                tasks.markFinished(taskId);
                if (!tasks.kind(taskId)?.isBackground) patchedStatusById.set(taskId, status);
                hold.touch(event);
              }
            } else if (subtype === 'compact_boundary') {
              // The full `compact`: metadata from `compact_metadata` (read defensively),
              // plus the summary, which may still be on its way — so the event is held
              // back (see `pendingCompact`). A previous held-back compaction was already
              // emitted above: each compaction yields its own `compact`.
              compactTurn.boundarySeen = true;
              // The boundary closes the compaction it ends.
              compactionOpen = false;
              // The context before the boundary is gone: a call made before it no
              // longer describes the window (M08 edge case, auto-compaction mid turn).
              resetMainCalls();
              compactBoundaryCount += 1;
              const index = compactBoundaryCount;
              const held: PendingCompact = {
                index,
                ...compactFieldsFromBoundary(event as Record<string, unknown>),
              };
              // Written by the hook callback, so read through a cast: control flow cannot
              // see that assignment.
              const early = earlyHookSummary as { index: number; summary?: string } | null;
              if (early?.index === index && early.summary !== undefined) {
                held.hookSummary = early.summary;
              }
              if (early && early.index <= index) earlyHookSummary = null;
              if (earlySyntheticSummary !== undefined) {
                held.syntheticSummary = earlySyntheticSummary;
                earlySyntheticSummary = undefined;
              }
              pendingCompact = held;
              // The preferred summary is already here: nothing left to wait for.
              if (held.hookSummary !== undefined) yield* flushPendingCompact();
            }
            break;
          }

          case 'result': {
            const resultEvent = event as Record<string, unknown>;
            // Consume the engine's own in-flight report for this turn exactly once:
            // it feeds both the `backgroundTasks` projection below and the keep-open
            // decision at the bottom, and must not leak into a later turn.
            const stopHookReported = stopHookTasks;
            stopHookTasks = undefined;

            // The engine's own list, from whichever place this SDK publishes it: the
            // Stop hook today, `result.background_tasks` if a future SDK adds it there.
            // The union of that and our own tracking, filtered to background work only,
            // is `projectBackgroundTasks()` — see its JSDoc for why a subagent must
            // never appear here even though it does hold the session.
            // Kinds the run's denies suppress are left out, kind by kind — the
            // same silence as the suppressed `background_task_*` events above
            // (with `shell` denied, the implied `orchestration` leaves no kind).
            const backgroundTasks = projectBackgroundTasks(
              tasks,
              [
                ...(Array.isArray(resultEvent.background_tasks)
                  ? (resultEvent.background_tasks as Record<string, unknown>[])
                  : []),
                ...(stopHookReported ?? []),
              ],
              suppressedTaskTypes,
            );

            // A turn that ran a local command (`/compact`) with no model generation
            // (A01 Event mapping, M01 `result` payload invariants, M08). The field is
            // read defensively: only the one value the contract knows is mapped.
            const localCommand = resultEvent.local_command === 'compact' ? ('compact' as const) : undefined;

            if (resultEvent.subtype === 'success' && localCommand !== undefined) {
              // A compaction still held back goes out first: `compact` before `result`.
              yield* flushPendingCompact();
              // The fallback failure report: a local `/compact` whose turn carried neither
              // a `compact_boundary` nor a `status` frame with `compact_result: 'failed'`
              // did not compact (an empty session, compaction disabled). The primary
              // source already reported a failure, so at most one `compact_failed` per
              // failed compaction, and never an `error` event. `error` only when the
              // frame supplies one.
              if (!compactTurn.boundarySeen && !compactTurn.failedSeen) {
                const error =
                  typeof resultEvent.compact_error === 'string' && resultEvent.compact_error.length > 0
                    ? resultEvent.compact_error
                    : undefined;
                compactionOpen = false;
                yield { type: 'compact_failed', ...(error !== undefined ? { error } : {}) };
              }
              // Not a context-window reading: no main-session model call ran, so usage is
              // all zeros and `contextSize` is 0 (M08), whatever the frame reports.
              yield {
                type: 'result',
                output: typeof resultEvent.result === 'string' ? resultEvent.result : '',
                rawMessages,
                localCommand,
                usage: { inputTokens: 0, outputTokens: 0 },
                contextSize: 0,
                sessionId,
                ...(lastTodoSnapshot ? { todoListSnapshot: lastTodoSnapshot } : {}),
                ...(backgroundTasks.length ? { backgroundTasks } : {}),
              };
            } else if (resultEvent.subtype === 'success') {
              // `usage` is the SDK's per-turn SUM over the turn's model calls (billing).
              const claudeUsage = normalizeClaudeUsage(resultEvent.usage) ?? { inputTokens: 0, outputTokens: 0 };
              // `contextSize` is the LAST main-session call's prompt plus output (M08),
              // never a sum over calls — not even as a fallback. The last call is the
              // one opened by the turn's latest main-session `message_start`; its input
              // side is its `assistant` frame's usage, its output side its last
              // `message_delta`'s `output_tokens`. When there is no such call after the
              // turn's last compaction, or it lacks either frame, there is no reading
              // of the window and `contextSize` is undefined (key absent; M08 edge
              // case). The `assistant` frame's `output_tokens` never stands in, and the
              // reading is never input-only. 0 is reserved for local-command results.
              const lastMainCall = latestMainCallId !== undefined ? mainCalls.get(latestMainCallId) : undefined;
              const contextSize =
                lastMainCall?.input !== undefined && lastMainCall.outputTokens !== undefined
                  ? lastMainCall.input.inputTokens + lastMainCall.outputTokens
                  : undefined;
              if (debugUsage()) {
                // Mirrors codex's `[agent-adapters codex] turn.completed` log.
                // Anthropic exposes input_tokens (fresh), cache_read_input_tokens,
                // and cache_creation_input_tokens as three additive buckets;
                // normalizeClaudeUsage rolls them into a single inputTokens
                // (OpenAI convention; see UsageStats JSDoc). This log shows
                // both the raw SDK shape and the normalized emit so cache
                // overlap / contextSize / fresh math can be verified.
                // normalizedUsage is the turn SUM (billing); contextSize comes from
                // lastMainCall, the turn's last main-session call merged from its
                // `assistant` frame (input) and last `message_delta` (outputTokens).
                console.error('[agent-adapters claude-code] result', {
                  rawSdkUsage: resultEvent.usage,
                  normalizedUsage: claudeUsage,
                  lastMainCall: lastMainCall
                    ? { id: latestMainCallId, input: lastMainCall.input ?? null, outputTokens: lastMainCall.outputTokens ?? null }
                    : null,
                  contextSize: contextSize ?? null,
                  sessionId,
                  resumed: params.resumeSessionId ?? null,
                });
              }
              yield {
                type: 'result',
                output: (resultEvent.result as string) ?? '',
                rawMessages,
                // PER-TURN, not cumulative. A run can emit several `result`s — a queued
                // mid-turn push, or the engine waking the model after background work —
                // and each one carries only its own turn's cost, so a run total is the
                // SUM of them (`sumUsageFromEvents()`). Measured on 0.3.153 and 0.3.210:
                // a second result routinely reports FEWER tokens than the first in every
                // field, which cumulative counting cannot do. Matches the SDK's own
                // docs — "each result only reflects the cost of that individual call…
                // accumulate the totals yourself":
                // https://code.claude.com/docs/en/agent-sdk/cost-tracking
                // Also NOT cross-session: on options.resume the SDK reports only this
                // query()'s tokens. Do not double-count with per-message usage on
                // NormalizedMessage.
                usage: claudeUsage,
                ...(contextSize !== undefined ? { contextSize } : {}),
                sessionId,
                ...(lastTodoSnapshot ? { todoListSnapshot: lastTodoSnapshot } : {}),
                ...(backgroundTasks.length ? { backgroundTasks } : {}),
              };
            } else {
              yield { type: 'error', error: new Error((resultEvent.result as string) ?? 'Unknown error'), phase: 'runtime' };
            }
            // Streaming-input end-of-turn policy. The consumer just saw this
            // turn's result (or error) and may have called pushMessage()
            // synchronously in response; combined with any pushes that arrived
            // during the turn, a non-empty channel keeps the session open so the
            // SDK runs the queued message(s) as the next turn — execute() emits
            // another result. An empty channel is closed synchronously here:
            // this pins the race window shut, so a pushMessage() landing after
            // close returns false and the consumer re-dispatches after-turn.
            // No await runs between the result yield and this check, so the
            // decision is atomic w.r.t. consumer pushes — no lost-message window.
            //
            // Task activity is the second keep-open reason (M17): the engine holds
            // the session past this result and wakes the model, which then needs the
            // control channel this transport carries.
            //
            // Two sources answer "is the engine coming back?", and the hold takes
            // their UNION, because each misses what the other catches:
            //
            //  - the engine's own `Stop`-hook report, when it names something in
            //    flight. Precise, but version-dependent — 0.3.153 leaves subagents out
            //    of it entirely and reported `[]` on a session it then resumed, so
            //    only its positive answer is load-bearing (see A01).
            //  - the adapter's own tracking, as "this run started ANY task". Coarse on
            //    purpose: nothing-in-flight is not the same as nothing-coming —
            //    observed on 0.3.210, three subagents all reported completion INSIDE
            //    the turn, and the engine still resumed the model for three further
            //    turns and asked a question at the end, which landed on a dead
            //    transport when the channel closed at that first result.
            //
            // Settled work then gets the short grace window and work still running
            // gets the long cap; both live in the hold.
            const engineHoldsSession = (stopHookReported?.length ?? 0) > 0;
            if (resultEvent.subtype === 'success' && inputChannel.hasPending()) {
              // keep open: SDK consumes the next queued message as a new turn
              hold.end();
              run.idleClock.end(HOLD_IDLE_KEY);
            } else if (
              resultEvent.subtype === 'success' &&
              (engineHoldsSession || tasks.touchedATask())
            ) {
              hold.begin();
              // Parked on the engine's wake-up, bounded by the hold's own grace and
              // cap. That wait is the hold's to judge: an idle expiry inside it would
              // report a run that already delivered its result as a failure.
              run.idleClock.begin(HOLD_IDLE_KEY);
            } else {
              hold.end();
              // The run is over; the SDK only has to shut down. Nothing past this
              // point may turn a delivered result into an idle expiry.
              run.idleClock.dispose();
              run.caps.dispose();
              inputChannel.close();
            }
            // The decision for this turn is made, so the settlements that fed it have
            // done their job. Forgetting them is what stops one early subagent from
            // arming the hold at every later `result` for the rest of the run.
            tasks.markTurnBoundary();
            // The main-session call tracking is per turn, whatever branch ran above.
            resetMainCalls();
            // The compaction record is per turn, and the turn's `result` closes a
            // compaction still open (M01): a later `compacting`, the continuation
            // turn after a held `result` included, opens a new one.
            compactTurn.boundarySeen = false;
            compactTurn.failedSeen = false;
            compactionOpen = false;
            break;
          }

          default:
            break;
        }
      }

      // A cap expiry aborts this run rather than closing the channel under a live
      // CLI, and the abort can land while the loop is parked on the SDK's next
      // message — which then resolves `done` and breaks the loop before the abort
      // branch is reached. Reporting it here is what keeps that race from ending the
      // run as an ordinary completion with no signal at all.
      // Gated on OUR OWN terminal reasons, not on `signal.aborted` alone. A consumer
      // that calls `abort()` after the final `result` — "I have what I need, stop the
      // session" — trips the flag on a run that completed successfully, and turning
      // that into a terminal error would report a good run as a failed one.
      if (backgroundHoldExpiredAfterMs !== null || timedOut || run.idleExpired || run.capExpired) {
        yield* endRunTerminally();
        return;
      }

      // The stream ended with a compaction still held back: report it, without a
      // summary if none came. A `compact` is never lost.
      yield* flushPendingCompact();

      // The ORDINARY end of the run, and it carries the same obligation. A turn can end
      // with a delegation the engine never reported on — `error_max_turns` closes the
      // channel while an Agent-tool `task_notification` is still seconds away — and once
      // this generator returns, nothing can ever arrive to close that pair. No terminal
      // error follows here, so this is the one flush that stands alone.
      yield* flushOpenSubagents();
    } catch (err) {
      if (run.abortController.signal.aborted) {
        yield* endRunTerminally();
        return;
      }
      // Same M06 obligation as `endRunTerminally()`, on the path that does NOT own the
      // terminal reason: the SDK's iterator threw for a reason of its own (transport
      // failure, CLI crash). The run still ends here, so every subagent it still has
      // open still has to be closed — before the error, never after it.
      settleAllPending();
      yield* flushPendingCompact();
      yield* flushOpenSubagents();
      yield { type: 'error', error: err instanceof Error ? err : new Error(String(err)), phase: 'runtime' };
    } finally {
      clearTimeout(timeoutId);
      // Tear down streaming-input state: detach the push handler so a late
      // pushMessage() returns false, and close the channel so the SDK isn't
      // left awaiting input.
      this.forgetRun(run);
      releaseSdkMcpInstances(claimedMcpInstances);
      hold.dispose();
      inputChannel.close();
      // Settle anything the SDK is still awaiting. This `finally` runs on EVERY exit
      // — the abort/timeout early returns, a throw, and a consumer that abandons the
      // stream mid-iteration (the generator's own `.return()`) — and only the
      // user-input drain settled the map before, so a promise the `PreToolUse`
      // bridge hook (`AskUserQuestion`) or an `onElicitation` call was awaiting on
      // any other path leaked its callback and closure for the lifetime of the
      // process. Here the hook is released with a cancel deny. Teardown never awaits
      // `Query.interrupt()` (see `interruptRun`): the settle, not the interrupt, is
      // what ends the wait.
      settleAllPending();
      // Re-entry attribution state is per run: no pending entry outlives `execute()`.
      pendingSendsByTaskId.clear();
      spawnToolUseIdByTaskId.clear();
      spawnNameByAgentCallId.clear();
      taskIdsBySpawnName.clear();
      await materialized?.cleanup().catch((err) =>
        console.warn('[agent-adapters] claude-code skill cleanup failed', err),
      );
    }
  }
}
