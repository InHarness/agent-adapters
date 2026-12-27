// Built-in tool gating (M18) — engine-neutral declaration of which CLASSES of
// built-in capability a run may not use, plus the runtime-confirmable
// gate-strength signal.
//
// Two deliberately-separate layers, mirroring src/path-scope.ts:
//   1. `architectureCapabilities(arch).toolGating` (src/capabilities.ts) — a
//      STATIC flat bool: does this adapter have ANY gating mechanism? It says
//      nothing about coverage or strength, and is `true` on an adapter that can
//      enforce some groups but not others (codex).
//   2. `probeToolGating(arch, groups, options?)` (here) — the per-group RUNTIME
//      signal: is this group enforceable at all, at what strength, and through
//      which documented holes? With path-scope inputs it also reports the
//      groups path-scope hides (M15) and what `autoApproveTools` restored. Synchronous and pre-dispatch ON PURPOSE: a startup
//      *event* arrives too late for a consumer to decline the run.
//
// THIS MODULE IS FAIL-CLOSED, and that is the opposite posture from M15
// path-scoping. Path-scope warns and continues; a requested group with no
// primitive on the target adapter REFUSES the run before anything is dispatched.
// Silently dropping an unrecognized entry from a security policy would enforce
// less than was asked for, so an unknown group string refuses too.
//
// Delivery of that refusal is an `{ type: 'error', error, phase: 'init' }` event
// yielded at the first `next()`, NOT a thrown exception: M01/M13 hold the
// invariant that an adapter never propagates a throw out of its async iterator
// ("a `result` then return, or an `error`" is the whole of the stream contract).
// "Pre-dispatch" describes the MOMENT OF DECISION — nothing reaches the SDK —
// not the delivery channel. The synchronous `probeToolGating` below is the
// channel a consumer uses to decline before it ever calls `execute()`.
//
// Deny-shaped for the consumer, allow-shaped inside the adapter: wherever the
// SDK supports it an adapter derives a RESIDUAL ALLOW-LIST from the non-denied
// groups and uses deny entries only as a backstop, so a built-in this library
// has never heard of is blocked rather than allowed. An adapter with no
// allow-list primitive (gemini) is fail-open on future built-ins by
// construction and is therefore capped at 'soft'.
//
// Scope: BUILT-INS ONLY. An MCP tool is never denied by group — MCP tool names
// are opaque and cannot be reliably classified, and guessing wrong in either
// direction is worse than declining. A run with every group denied can still
// call every MCP tool it was given; the consumer's remedy is to withhold the
// server.

import type { RuntimeExecuteParams, SubagentsExclusiveRefusal } from './types.js';
import { AdapterToolPolicyError } from './types.js';
import { architectureCapabilities } from './capabilities.js';
// Circular on purpose and safe: opencode.ts uses this module only inside
// functions, and this module calls `opencodeEffectiveDeniedGroups` only at probe
// time — neither touches the other at module-evaluation time.
import { opencodeEffectiveDeniedGroups } from './adapters/opencode.js';

/**
 * A class of built-in tool capability. The meanings are normative: an adapter
 * maps its SDK's tool identifiers onto these — never the reverse.
 *
 * - `shell` — executing an OS command in any form, INCLUDING background-process
 *   inspection, monitoring and stopping, and any general-purpose code-execution
 *   tool (a JS REPL is a shell).
 * - `skills` — invoking a skill: loading a bundle of instructions the run was
 *   given or discovered (M05). A skill can drive the shell, so a `shell` deny
 *   also denies `skills` on every adapter (`shell ⇒ skills`, deny only); a
 *   `skills` deny never denies `shell`.
 * - `file-read` — reading, listing or searching files, notebooks included.
 * - `file-write` — creating, editing or deleting files, persisting memory, and
 *   entering or leaving a separate working tree.
 * - `web` — fetching URLs and web search.
 * - `delegation` — spawning, listing or messaging a helper agent OF THIS RUN:
 *   the subagent-spawning tool under every alias, and the tools that continue or
 *   enumerate one. It covers spawns of the run's own subagent definitions and of
 *   the SDK's built-in agent types alike (`subagentsExclusive` narrows it to the
 *   former). Denying it closes the delegation surface outright instead of
 *   relying on deny-propagation into each spawned helper — which is what stops a
 *   helper from laundering a capability the parent denied.
 * - `orchestration` — launching agents through a harness-level orchestrator
 *   rather than as a helper of this run: running a multi-agent workflow and
 *   firing a remote trigger. Those agents are outside deny-propagation, which is
 *   why an adapter may imply this group from others. Denying it also removes the
 *   `'workflow'` task kind.
 * - `product-surface` — tools that address a human UI, the account,
 *   notifications or the harness's own modes rather than the task: entering and
 *   leaving plan mode, findings and feedback reports, onboarding,
 *   notifications, skill and goal proposals and push notifications.
 * - `product-files` — product tools that move local files to or from a human
 *   UI, the account or a remote design or project surface, at a path the run
 *   does not bound: file attachments of out-of-band messages to the user,
 *   artifacts, and design and project synchronisation. Path-scope hides it on
 *   claude-code at both strengths.
 * - `mcp-resources` — the BUILT-INS that list, read or refresh the resources and
 *   tools of connected MCP servers. The tools an MCP server itself serves stay
 *   outside every group.
 *
 * Not a group: the CORE — task tracking, deferred-tool search and the
 * user-input request — is kept under every deny.
 *
 * Widening this union is a breaking change for a consumer that switches on it
 * exhaustively — `delegation` arrived in 0.9.12; `orchestration`,
 * `product-surface` and `mcp-resources` in 0.15.0; `skills` and
 * `product-files` in 0.21.0.
 */
export type ToolGroup =
  | 'shell'
  | 'skills'
  | 'file-read'
  | 'file-write'
  | 'web'
  | 'delegation'
  | 'orchestration'
  | 'product-surface'
  | 'product-files'
  | 'mcp-resources';

/**
 * The whole {@link ToolGroup} union as an ordered constant — the complete group
 * vocabulary of THIS library version. Anything outside it refuses the run, and
 * `keepToolGroups` resolves against it: every group not kept is denied, so a
 * group added by a later version is denied for every consumer of that field.
 */
export const ALL_TOOL_GROUPS: readonly ToolGroup[] = [
  'shell',
  'skills',
  'file-read',
  'file-write',
  'web',
  'delegation',
  'orchestration',
  'product-surface',
  'product-files',
  'mcp-resources',
];

/** @deprecated Use {@link ALL_TOOL_GROUPS}; kept as an alias of the same constant. */
export const TOOL_GROUPS: readonly ToolGroup[] = ALL_TOOL_GROUPS;

/**
 * Enforcement strength for one group on one adapter.
 *
 * - `hard` — enforced OUTSIDE the model: an OS sandbox posture, or a
 *   server-side refusal before the tool executes.
 * - `soft` — the tool is removed from the model's context/catalog. A
 *   model-behaviour gate, not a sandbox.
 * - `none` — the group has members on this adapter but no primitive removes
 *   them; requesting it refuses the run. A group with NO member at the
 *   adapter's pin is never `none`: it is accepted and reported `soft` (see
 *   MEMBERLESS). Neither is an IMPLIED group: one with members but no
 *   primitive is accepted and reported `soft` (see
 *   IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE).
 */
export type ToolGatingStrength = 'hard' | 'soft' | 'none';

/**
 * The plan-mode preset — M01's preset-registry convention in its first
 * instance: a named, library-built constant that desugars a coarse consumer
 * flag into the fine-grained contract.
 *
 * `planMode: true` IS these groups. It is not a weaker mode: it produces
 * identical deny-groups and inherits the fail-closed posture, so an adapter
 * that used to ignore plan mode with a console warning now refuses the run.
 * The documented opt-out is an explicit empty `disallowedToolGroups`.
 *
 * Reads and web stay available — plan mode must still be able to research.
 * `delegation` is deliberately NOT in the preset: a plan-mode run may still
 * hand its research to a helper (which inherits the same denies).
 */
export const PLAN_MODE_DENY_GROUPS: readonly ToolGroup[] = ['file-write', 'shell'];

/** One record per requested group, returned by {@link probeToolGating}. */
export interface ToolGatingReport {
  group: ToolGroup;
  /** False → requesting this group refuses the run on this adapter. */
  enforceable: boolean;
  strength: ToolGatingStrength;
  /**
   * Canon list of documented bypasses. A group with a documented escape surface
   * is NEVER reported `hard` — the probe reports `soft` and names the surface.
   */
  escapeSurfaces: string[];
  /**
   * Set only on a record that exists because of an implication (M18 L1/L2) or
   * of path-scope hiding (M15 L2) rather than because the group was requested.
   * Absent on every requested group. On an implied record it names the
   * requesting group(s) or field (`'subagentsExclusive'`) that imply it; on a
   * group path-scope hides it names the path field(s) the run declared
   * (`['allowedPaths']`, `['disallowedPaths']` or both, from
   * {@link ProbeToolGatingOptions.pathFields}). Present on EVERY adapter,
   * because `shell ⇒ skills` is universal (`['shell']` on the implied
   * `skills`); beside it the adapter-local ones: claude-code (`orchestration`
   * follows the capability denies, `delegation` and `subagentsExclusive`;
   * `product-files` follows `file-read` and `file-write`) and opencode
   * (`file-read` implies `delegation`). An implied deny wins over the path
   * field: a group a deny implication adds that path-scope would also hide is
   * reported denied, its `impliedBy` naming the implying group(s) — on
   * claude-code, `product-files` under a `file-read` or `file-write` deny in a
   * path-scoped run.
   */
  impliedBy?: string[];
  /**
   * Set only on a group path-scope hides, when `autoApproveTools` restored some
   * of its identifiers (M15 L2 layer 3): `tools` lists the restored identifiers.
   * They are visible and callable with a reach the scope does not bound, by the
   * consumer's choice; the rest of the group stays hidden.
   */
  restoredBy?: { field: 'autoApproveTools'; tools: string[] };
}

/** A path-scope field a run may declare (M15 L1). */
export type PathScopeField = 'allowedPaths' | 'disallowedPaths';

/**
 * The path-scope gate strength a run actually gets, confirmed at runtime AFTER
 * degradation (a hard request on a host with no OS sandbox runs `soft`).
 * `none` — no scope requested, or an adapter that does not honour the fields.
 */
export type PathScopeGateStrength = 'soft' | 'hard' | 'none';

/**
 * The reach class of one built-in identifier at one gate strength (M15 L1) —
 * the class belongs to the pair (identifier × strength), not to the identifier.
 *
 * - `none` — reaches no path beyond what the run already holds: no path
 *   argument, reach fixed inside `cwd`, or reach equal to the run's own.
 * - `path-ruled` — reach set by a path argument this gate's rules cover
 *   (permission rules under `soft`, the OS sandbox under `hard`).
 * - `unconfinable` — arbitrary reach no surface of this gate bounds.
 *
 * Built-ins only: a consumer MCP tool has no reach class and is never hidden.
 * An adapter-suppressed identifier, or one the adapter withholds under the run's
 * condition, takes no part in the hiding rule. A group holding an
 * `unconfinable` identifier at the run's strength is hidden whole (M15 L2
 * hiding rule); a memberless group is never hidden. Which identifier holds
 * which class is an adapter fact; what this module keeps is its consequence,
 * the groups hidden per strength ({@link pathScopeHiddenGroups}): on
 * claude-code the `product-files` tools move files at a path no gate bounds,
 * so they are `unconfinable` at both strengths, and on gemini the skill tool
 * (`activate_skill`) is `unconfinable` under the soft gate.
 */
export type PathScopeReachClass = 'none' | 'path-ruled' | 'unconfinable';

/** Optional run context for {@link probeToolGating}. */
export interface ProbeToolGatingOptions {
  /**
   * M06 definitions-only delegation. On claude-code it implies an
   * `orchestration` deny; it implies nothing on any other adapter.
   */
  subagentsExclusive?: boolean;
  /**
   * The path-scope gate strength the run will get, confirmed at runtime AFTER
   * degradation. `soft`/`hard` lets the probe report the groups path-scope
   * hides at that strength; absent or `none` hides nothing.
   */
  pathScope?: PathScopeGateStrength;
  /**
   * The path fields the run declared (non-empty). A hidden group's record names
   * them in `impliedBy`, in this order (deduplicated).
   */
  pathFields?: PathScopeField[];
  /**
   * The run's `autoApproveTools`. An entry naming an identifier of a group
   * path-scope hides restores that one identifier (reported in `restoredBy`);
   * it never restores a sibling nor anything a deny removed.
   */
  autoApproveTools?: string[];
}

/** The per-adapter matrix backing both the probe and the pre-dispatch refusal,
 *  so the two can never disagree. */
type GroupMatrix = Record<ToolGroup, { strength: ToolGatingStrength; escapeSurfaces: string[] }>;

const NONE = { strength: 'none' as const, escapeSurfaces: [] };

/**
 * The escape surface of a group with no member at the adapter's pin. Exact
 * wording is canon (M18 L2): a consumer may match on it.
 */
export const MEMBERLESS_ESCAPE_SURFACE =
  'no member at this pin; a member added by a peer-SDK bump is not gated until the mapping names it';

/**
 * A group with no member on the adapter at its pin. There is nothing to remove,
 * so a deny is ACCEPTED (it does not refuse the run) and reported `soft` with
 * the canon escape surface — only a group that has members but no primitive
 * refuses.
 */
const MEMBERLESS = { strength: 'soft' as const, escapeSurfaces: [MEMBERLESS_ESCAPE_SURFACE] };

/**
 * The escape surface of an IMPLIED group that has members but no primitive on
 * the adapter (M18 L2, degradation rule 1). Exact wording is canon: a consumer
 * may match on it. The implying deny is applied; the implied group's members
 * stay offered. A REQUESTED group in the same position still refuses the run.
 */
export const IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE =
  'implied group with no primitive on this adapter; its members stay offered';

// claude-code: the deny rides the built-in allow-list on `options.tools` plus
// `disallowedTools` as backstop — never the shared `permissions.allow`/`deny`
// surface, which M15 path-scope and auto-approval also write and which could
// therefore re-widen a deny. Removing a tool from the model's catalog is a
// model-behaviour gate, so every group here is 'soft' by construction.
const CLAUDE_CODE_MATRIX: GroupMatrix = {
  shell: {
    strength: 'soft',
    escapeSurfaces: [
      'a spawned subagent does not natively inherit the parent run\'s tool denies; the adapter propagates the deny into every subagent definition it sends, but a built-in subagent type the SDK spawns on its own is outside that reach',
      'propagation only carries the deny into helpers the delegation tools create; for no delegated execution at all, deny `delegation` outright rather than relying on propagation into each helper',
    ],
  },
  // `Skill` — moved out of `shell`. Denied on its own, or through `shell ⇒ skills`.
  skills: {
    strength: 'soft',
    escapeSurfaces: [
      'a spawned subagent does not natively inherit the parent run\'s skills deny; the adapter propagates the deny into every subagent definition it sends, but a built-in subagent type the SDK spawns on its own is outside that reach',
      'with `shell` kept, a kept skill tool can drive the shell — by design; denying `shell` denies `skills` too, so a run with no shell keeps no skill',
    ],
  },
  'file-read': {
    strength: 'soft',
    escapeSurfaces: [
      'with `shell` still allowed, native builds can serve search and file reads through the shell, so this deny is bypassable — deny `shell` too for a boundary',
    ],
  },
  'file-write': { strength: 'soft', escapeSurfaces: [] },
  web: {
    strength: 'soft',
    escapeSurfaces: [
      'a built-in MCP web-fetch identifier the deny mechanism does not reliably filter',
    ],
  },
  delegation: {
    strength: 'soft',
    escapeSurfaces: [
      'with `delegation` kept and `subagentsExclusive` unset, the spawning tool accepts the SDK\'s built-in agent types as well as the run\'s own definitions, so a helper the consumer never defined can be started — set `subagentsExclusive` to close it at call time',
    ],
  },
  orchestration: {
    strength: 'soft',
    escapeSurfaces: [
      'with `orchestration` kept, agents launched by a workflow or a remote trigger are not this run\'s helpers, so neither deny-propagation into subagent definitions nor `subagentsExclusive` reaches them; with no capability group, `delegation` or `subagentsExclusive` requested nothing implies an `orchestration` deny and the surface is open — deny `orchestration` to close it',
    ],
  },
  'product-surface': { strength: 'soft', escapeSurfaces: [] },
  // Moves local files to or from a human UI, the account or a remote design or
  // project surface, at a path the run does not bound.
  'product-files': { strength: 'soft', escapeSurfaces: [] },
  'mcp-resources': { strength: 'soft', escapeSurfaces: [] },
};

// codex: `ThreadOptions` has a whole-run `sandboxMode` and a web-search toggle,
// and nothing else. There is no shell toggle and no per-tool primitive; the
// permission-profile family that could express read-denial is incompatible with
// the sandbox posture and is unreachable through config passthrough (nested
// keys are flattened into dotted paths by raw concatenation without quoting).
// So `shell` and `file-read` REFUSE — the fail-closed exception to codex's
// usual warn-and-degrade.
const CODEX_MATRIX: GroupMatrix = {
  shell: NONE,
  // No skill tool at the pin (still to be confirmed against the SDK, A02):
  // nothing to remove, so a deny — requested or implied by `shell` — is accepted.
  skills: MEMBERLESS,
  'file-read': NONE,
  // 'read-only' is an OS sandbox posture: writes are blocked even from the
  // shell, which is why this is hard rather than soft. It is HARD BUT COARSE —
  // reads and the shell stay live — which the porous-combination warning says
  // out loud on every run that denies file-write without denying shell.
  'file-write': { strength: 'hard', escapeSurfaces: [] },
  web: { strength: 'hard', escapeSurfaces: [] },
  // Codex has no subagent concept, no orchestrator, no product-surface or
  // product-files tools and no MCP-resource built-ins at its pin: nothing to
  // remove, so a deny is accepted (a loosening — `delegation` used to refuse).
  delegation: MEMBERLESS,
  orchestration: MEMBERLESS,
  'product-surface': MEMBERLESS,
  'product-files': MEMBERLESS,
  'mcp-resources': MEMBERLESS,
};

// opencode: the strongest of the four. Server-side `permission` buckets with a
// '*' wildcard default; a denied tool is REFUSED BEFORE EXECUTION, not prompted.
// The server's permission schema ends in a catch-all, so an unknown or mistyped
// bucket name is accepted and silently ignored with no validation error — which
// is why `hard` may only be claimed for buckets confirmed against the running
// server version (the SDK does not bundle the server, so the pin, the resolved
// SDK and the installed binary can be three different versions). Every bucket
// this adapter writes is confirmed against opencode 1.4.6, hence no escape
// surface here; see the bucket table in src/adapters/opencode.ts.
const OPENCODE_MATRIX: GroupMatrix = {
  shell: { strength: 'hard', escapeSurfaces: [] },
  // The native `skill` tool exists, but no permission bucket covering it is
  // confirmed: under confirmed-buckets-only there is no primitive. A requested
  // `skills` deny refuses; the `skills` a `shell` deny implies is accepted and
  // reported soft, the tool staying offered (degradation rule 1).
  skills: NONE,
  'file-read': { strength: 'hard', escapeSurfaces: [] },
  'file-write': { strength: 'hard', escapeSurfaces: [] },
  web: { strength: 'hard', escapeSurfaces: [] },
  // The `task` bucket. Adapter-local rule: denying `file-read` ALSO denies this
  // group on opencode, because the server folds delegation into the read
  // permission — see src/adapters/opencode.ts.
  delegation: { strength: 'hard', escapeSurfaces: [] },
  orchestration: MEMBERLESS,
  'product-surface': MEMBERLESS,
  'product-files': MEMBERLESS,
  'mcp-resources': MEMBERLESS,
};

// gemini: exclusion happens when the tool registry is built, BEFORE the
// approval policy runs — so a denied tool is never registered, never reaches
// the model, and an auto-approving `yolo` mode cannot bypass it (there is
// nothing registered to approve). But `excludeTools` is deny-only with no
// allow-list counterpart, so gemini cannot satisfy the residual-allow-list
// invariant: a built-in added by a peer-SDK bump stays available until the
// group mapping names it. That caps every group at 'soft'.
const GEMINI_DENY_ONLY =
  '`excludeTools` is deny-only with no allow-list counterpart, so a built-in added by a peer-SDK bump stays available until the group mapping names it';
const GEMINI_MATRIX: GroupMatrix = {
  shell: { strength: 'soft', escapeSurfaces: [GEMINI_DENY_ONLY] },
  // The skill-activation tool (`activate_skill`) under the same registry
  // exclusion as every other group: a deny, requested or implied by `shell`,
  // excludes it and is reported soft.
  skills: { strength: 'soft', escapeSurfaces: [GEMINI_DENY_ONLY] },
  'file-read': {
    strength: 'soft',
    escapeSurfaces: [
      GEMINI_DENY_ONLY,
      'the SDK\'s own subagent tools (e.g. `codebase_investigator`) read the codebase, so with `delegation` still allowed this deny is bypassable through a spawned helper — deny `delegation` too for a boundary',
    ],
  },
  'file-write': { strength: 'soft', escapeSurfaces: [GEMINI_DENY_ONLY] },
  web: { strength: 'soft', escapeSurfaces: [GEMINI_DENY_ONLY] },
  delegation: { strength: 'soft', escapeSurfaces: [GEMINI_DENY_ONLY] },
  orchestration: MEMBERLESS,
  'product-surface': MEMBERLESS,
  'product-files': MEMBERLESS,
  'mcp-resources': MEMBERLESS,
};

/** No known primitive — every group refuses. The safe default for a custom
 *  architecture the library has never heard of. */
const UNKNOWN_MATRIX: GroupMatrix = {
  shell: NONE,
  skills: NONE,
  'file-read': NONE,
  'file-write': NONE,
  web: NONE,
  delegation: NONE,
  orchestration: NONE,
  'product-surface': NONE,
  'product-files': NONE,
  'mcp-resources': NONE,
};

function matrixFor(architecture: string): GroupMatrix {
  switch (architecture) {
    case 'claude-code':
    case 'claude-code-ollama':
    case 'claude-code-minimax':
      return CLAUDE_CODE_MATRIX;
    case 'codex':
      return CODEX_MATRIX;
    case 'opencode':
    case 'opencode-openrouter':
      return OPENCODE_MATRIX;
    case 'gemini':
      return GEMINI_MATRIX;
    default:
      return UNKNOWN_MATRIX;
  }
}

/**
 * The per-architecture hidden-groups hook (M15 L2 hiding rule, adapter ×
 * strength matrix): the groups path-scope hides whole at the strength the run
 * gets AFTER degradation, because each contains an `unconfinable` identifier at
 * that strength. Held next to {@link matrixFor} so the probe and the
 * pre-dispatch refusal read the same table, and adapters read it rather than
 * re-derive it.
 *
 * - claude-code family: `soft` → `shell`, `skills`, `orchestration`,
 *   `product-files` (`Bash`, `Monitor`, `REPL`, `Skill`, `Workflow`,
 *   `RemoteTrigger` and the product-files tools are unconfinable under
 *   permission rules); `hard` → `orchestration`, `product-files` (the OS
 *   sandbox bounds the subprocesses of the rest; nothing bounds the
 *   orchestrated agents nor the product-files transfers).
 * - gemini: `soft` → `shell` (`run_shell_command`, background-process tools
 *   included) and `skills` (`activate_skill`, which can load skills discovered
 *   outside `cwd`); `save_memory` is withheld under any path-scope, so it hides
 *   no `file-write`.
 * - codex, opencode, unknown architectures: nothing hidden.
 *
 * A memberless group has no unconfinable identifier and is never listed.
 * Returned in `ALL_TOOL_GROUPS` order.
 */
export function pathScopeHiddenGroups(
  architecture: string,
  strength: PathScopeGateStrength | undefined,
): ToolGroup[] {
  if (strength === undefined || strength === 'none') return [];
  switch (architecture) {
    case 'claude-code':
    case 'claude-code-ollama':
    case 'claude-code-minimax':
      return strength === 'soft'
        ? ['shell', 'skills', 'orchestration', 'product-files']
        : ['orchestration', 'product-files'];
    case 'gemini':
      return strength === 'soft' ? ['shell', 'skills'] : [];
    default:
      return [];
  }
}

/**
 * The per-adapter restoration table (M15 L2 layer 3): the identifiers of a
 * hidden group an `autoApproveTools` entry can restore, matched by exact name.
 *
 * - claude-code family: every name the adapter's `CLAUDE_CODE_TOOL_GROUPS`
 *   lists for a group the hiding rule can hide (aliases are names of their own;
 *   restoring one restores only that name). Kept here rather than imported, so
 *   this module stays free of an import cycle with the adapter; a unit test
 *   holds the two equal.
 * - gemini: none. The adapter has no auto-approval primitive and ignores
 *   `autoApproveTools` with a warning, so a hidden group cannot be restored
 *   there.
 * - everything else hides nothing, so there is nothing to restore.
 */
export const CLAUDE_CODE_RESTORABLE_IDENTIFIERS: Readonly<Partial<Record<ToolGroup, readonly string[]>>> = {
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
  skills: ['Skill'],
  orchestration: ['Workflow', 'RemoteTrigger'],
  'product-files': ['SendUserMessage', 'Brief', 'Artifact', 'DesignSync', 'Projects'],
};

function restorableIdentifiers(architecture: string, group: ToolGroup): readonly string[] {
  switch (architecture) {
    case 'claude-code':
    case 'claude-code-ollama':
    case 'claude-code-minimax':
      return CLAUDE_CODE_RESTORABLE_IDENTIFIERS[group] ?? [];
    default:
      return [];
  }
}

/** One group path-scope hides for a run, as {@link resolvePathScopeHiding} returns it. */
export interface PathScopeHiddenGroup {
  group: ToolGroup;
  /**
   * Identifiers of this group `autoApproveTools` restored, in the order given
   * there (deduplicated). Empty → the whole group stays hidden.
   */
  restored: string[];
}

/** The layer 1–3 outcome of a run, as {@link resolvePathScopeHiding} returns it. */
export interface PathScopeHiding {
  /**
   * Layer 1: the effective M18 deny — the requested groups (deduplicated, in
   * the order given) followed by every group a deny implication adds.
   */
  denied: ToolGroup[];
  /**
   * Layer 2: the groups path-scope hides at the post-degradation strength, less
   * every group layer 1 denies (such a group is reported denied, never hidden),
   * in `ALL_TOOL_GROUPS` order, each with its layer-3 restorations.
   */
  hidden: PathScopeHiddenGroup[];
  /** Layer 3: every restored identifier, across the hidden groups. */
  restored: string[];
}

/**
 * The single source of the path-scope hiding and restoration decision (M15 L2
 * layers 1–3), shared by {@link probeToolGating}, the pre-dispatch refusal and
 * the adapters, so none of them re-derives it.
 *
 * 1. An M18 deny wins: `requestedGroups` and the groups their deny
 *    implications add are never hidden and never restored.
 * 2. Path-scope hides the groups of {@link pathScopeHiddenGroups} at
 *    `options.pathScope`. Hiding is not a deny: it fires no implication.
 * 3. `options.autoApproveTools` restores single identifiers of a hidden group
 *    — the named ones only, never a sibling.
 *
 * Consumer MCP tools are outside every group and never hidden.
 */
export function resolvePathScopeHiding(
  architecture: string,
  requestedGroups: readonly ToolGroup[],
  options: ProbeToolGatingOptions = {},
): PathScopeHiding {
  const requested = dedupeGroups(requestedGroups);
  const denied = [...requested, ...impliedGroups(architecture, requested, options).map((i) => i.group)];
  const autoApprove = [...new Set(options.autoApproveTools ?? [])];
  const hidden: PathScopeHiddenGroup[] = pathScopeHiddenGroups(architecture, options.pathScope)
    .filter((group) => !denied.includes(group))
    .map((group) => {
      const names = restorableIdentifiers(architecture, group);
      return { group, restored: autoApprove.filter((tool) => names.includes(tool)) };
    });
  return { denied, hidden, restored: hidden.flatMap((h) => h.restored) };
}

function dedupeGroups(groups: readonly ToolGroup[]): ToolGroup[] {
  const out: ToolGroup[] = [];
  for (const group of groups) {
    if (isToolGroup(group) && !out.includes(group)) out.push(group);
  }
  return out;
}

/** Groups whose deny implies `orchestration` on claude-code (M18 L2, A01). */
const CLAUDE_CODE_ORCHESTRATION_TRIGGERS: readonly ToolGroup[] = [
  'delegation',
  'shell',
  'file-read',
  'file-write',
  'web',
];

/**
 * Groups whose deny implies `product-files` on claude-code (M18 L2, A01), in
 * the order `impliedBy` lists them. Nothing else implies it: its tools move
 * files at a path the run does not bound, but launch no agent and run no
 * command, so `shell`, `web`, `delegation` and `subagentsExclusive` do not.
 */
const CLAUDE_CODE_PRODUCT_FILES_TRIGGERS: readonly ToolGroup[] = ['file-read', 'file-write'];

/**
 * The implication hook: the groups an adapter denies IN ADDITION to the
 * requested ones, each with what implies it. Deny implications only — path-scope
 * hiding never fires them.
 *
 * - every adapter: `shell ⇒ skills` (M18 L1). One-way: a `shell` deny —
 *   explicit, from the plan-mode preset or from the `keepToolGroups` complement,
 *   all of which arrive here as requested groups — also denies `skills`; a
 *   `skills` deny never denies `shell`.
 *
 * Beside it, per-architecture on purpose — M18 forbids making either of these
 * universal:
 *
 * - claude-code family: `orchestration` is implied by a deny of any of
 *   `delegation`, `shell`, `file-read`, `file-write`, `web`, or by
 *   `subagentsExclusive` — agents launched by orchestration sit outside
 *   deny-propagation and the exclusivity check, so they would launder the deny.
 *   Independently, `product-files` is implied by a deny of `file-read` and/or
 *   `file-write` (`impliedBy` lists whichever is present, in that order) and by
 *   nothing else — its tools move files to or from a path the run does not
 *   bound, so they would launder a file deny. Each rule is skipped only when
 *   its own group was requested. Under path-scope an implied `product-files`
 *   is reported denied, not hidden: the implied deny wins over the path field.
 * - opencode family: `delegation` is implied by `file-read`, through the same
 *   `opencodeEffectiveDeniedGroups` the adapter builds its permission map from,
 *   so the probe and the enforced buckets cannot disagree.
 */
function impliedGroups(
  architecture: string,
  requested: readonly ToolGroup[],
  options: ProbeToolGatingOptions,
): Array<{ group: ToolGroup; impliedBy: string[] }> {
  const out: Array<{ group: ToolGroup; impliedBy: string[] }> = [];
  if (requested.includes('shell') && !requested.includes('skills')) {
    out.push({ group: 'skills', impliedBy: ['shell'] });
  }
  switch (architecture) {
    case 'claude-code':
    case 'claude-code-ollama':
    case 'claude-code-minimax': {
      if (!requested.includes('orchestration')) {
        const impliedBy: string[] = requested.filter((g) => CLAUDE_CODE_ORCHESTRATION_TRIGGERS.includes(g));
        if (options.subagentsExclusive) impliedBy.push('subagentsExclusive');
        if (impliedBy.length > 0) out.push({ group: 'orchestration', impliedBy });
      }
      if (!requested.includes('product-files')) {
        const impliedBy: string[] = CLAUDE_CODE_PRODUCT_FILES_TRIGGERS.filter((g) => requested.includes(g));
        if (impliedBy.length > 0) out.push({ group: 'product-files', impliedBy });
      }
      break;
    }
    case 'opencode':
    case 'opencode-openrouter':
      for (const group of opencodeEffectiveDeniedGroups(requested)) {
        if (!requested.includes(group)) out.push({ group, impliedBy: ['file-read'] });
      }
      break;
    default:
      break;
  }
  return out;
}

function isToolGroup(value: unknown): value is ToolGroup {
  return typeof value === 'string' && (ALL_TOOL_GROUPS as readonly string[]).includes(value);
}

/** What {@link resolveDeniedGroups} computed for a run. */
export interface ResolvedToolGroups {
  /**
   * Preset-derived ∪ explicitly requested ∪ the complement of `keepToolGroups`,
   * deduplicated, in `ALL_TOOL_GROUPS` order.
   */
  groups: ToolGroup[];
  /** Entries that are not a known group. Non-empty ⇒ the run is refused. */
  unknown: string[];
  /**
   * The consumer asked for gating: a non-empty `disallowedToolGroups`, the
   * plan-mode preset, or `keepToolGroups` present at all — even `[]`.
   */
  requested: boolean;
}

/**
 * Resolve the run's deny set: the plan-mode preset ∪ `disallowedToolGroups` ∪
 * — when `keepToolGroups` is present — every group of `ALL_TOOL_GROUPS` not
 * named in it.
 *
 * Deny-only and ADDITIVE: a preset can never be weakened by omitting its groups
 * from `disallowedToolGroups`, and DENY WINS — a group both kept and denied (by
 * the field or a preset) is denied; `keepToolGroups` never re-admits anything.
 * Duplicates collapse and order is insignificant — naming the same group twice
 * applies it once. An unknown string in EITHER field lands in `unknown`, which
 * refuses the run.
 *
 * The complement is taken against THIS library version's `ALL_TOOL_GROUPS`, so
 * a group added by a later version is denied for every `keepToolGroups`
 * consumer. Empty-array asymmetry: `disallowedToolGroups: []` is a no-op,
 * `keepToolGroups: []` denies every group.
 *
 * Both fields absent, or `[]` deny with no preset and no keep → today's
 * behaviour byte for byte.
 */
export function resolveDeniedGroups(
  params: Pick<RuntimeExecuteParams, 'disallowedToolGroups' | 'keepToolGroups' | 'planMode'>,
): ResolvedToolGroups {
  const explicit = params.disallowedToolGroups ?? [];
  const preset = params.planMode ? PLAN_MODE_DENY_GROUPS : [];
  const keep = params.keepToolGroups;
  const requested = explicit.length > 0 || preset.length > 0 || keep !== undefined;

  const seen = new Set<ToolGroup>();
  const unknown: string[] = [];
  const noteUnknown = (entry: unknown): void => {
    if (!unknown.includes(String(entry))) unknown.push(String(entry));
  };
  for (const entry of [...preset, ...explicit]) {
    if (isToolGroup(entry)) seen.add(entry);
    else noteUnknown(entry);
  }

  if (keep !== undefined) {
    const kept = new Set<ToolGroup>();
    for (const entry of keep) {
      if (isToolGroup(entry)) kept.add(entry);
      else noteUnknown(entry);
    }
    // Complement against the running version's vocabulary. A kept group that is
    // also denied above stays in `seen` — deny wins.
    for (const group of ALL_TOOL_GROUPS) {
      if (!kept.has(group)) seen.add(group);
    }
  }

  // Stable `ALL_TOOL_GROUPS` order so the resolved set is comparable by value —
  // session-resume's immutability check compares these structurally.
  return { groups: ALL_TOOL_GROUPS.filter((g) => seen.has(g)), unknown, requested };
}

/**
 * Resolve, synchronously and BEFORE dispatch, what each requested group will
 * actually get on this adapter — so a consumer can decline the run rather than
 * learn from a post-hoc warning.
 *
 * Returns one record per requested group, in the order given (duplicates are
 * collapsed), followed by one record per group an implication adds — the
 * universal `shell ⇒ skills` first, then the adapter-local ones — each carrying
 * `impliedBy`. An implied group that has members but no primitive on the
 * adapter is reported `{ enforceable: true, strength: 'soft' }` with
 * {@link IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE} (degradation rule 1); the same
 * group requested is `none` and refuses. Unknown group strings are not reported
 * here; they are a refusal, surfaced through {@link checkToolPolicy}.
 *
 * Then one record per group path-scope hides at `options.pathScope` (the
 * strength after degradation), in `ALL_TOOL_GROUPS` order, from
 * {@link resolvePathScopeHiding}: `impliedBy` names `options.pathFields`, and
 * `restoredBy` lists the identifiers `options.autoApproveTools` restored, when
 * any. A group a deny removes — requested or implied — is reported denied and
 * never also hidden; hiding fires no implication. A hidden group is removed
 * from the catalog, so its record is enforceable and `soft`, with the
 * adapter's escape surfaces for that group.
 *
 * The optional third argument carries run context: what an implication keys on
 * (`subagentsExclusive`) and the path-scope inputs (`pathScope`, `pathFields`,
 * `autoApproveTools`); the two-argument form is unchanged in meaning.
 */
export function probeToolGating(
  architecture: string,
  requestedGroups: readonly ToolGroup[],
  options: ProbeToolGatingOptions = {},
): ToolGatingReport[] {
  const matrix = matrixFor(architecture);
  const requested = dedupeGroups(requestedGroups);
  const record = (group: ToolGroup): ToolGatingReport => {
    const { strength, escapeSurfaces } = matrix[group];
    return { group, enforceable: strength !== 'none', strength, escapeSurfaces: [...escapeSurfaces] };
  };
  const out = requested.map(record);
  for (const { group, impliedBy } of impliedGroups(architecture, requested, options)) {
    const base = record(group);
    // Rule 1: an implied group is not a requested one — no primitive means its
    // members stay offered, not that the implying deny is refused.
    const implied: ToolGatingReport =
      base.strength === 'none'
        ? { group, enforceable: true, strength: 'soft', escapeSurfaces: [IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE] }
        : base;
    out.push({ ...implied, impliedBy: [...impliedBy] });
  }
  const pathFields = [...new Set(options.pathFields ?? [])];
  for (const { group, restored } of resolvePathScopeHiding(architecture, requested, options).hidden) {
    const base = record(group);
    const hidden: ToolGatingReport =
      base.strength === 'soft' ? base : { group, enforceable: true, strength: 'soft', escapeSurfaces: base.escapeSurfaces };
    out.push({
      ...hidden,
      impliedBy: [...pathFields],
      ...(restored.length > 0 ? { restoredBy: { field: 'autoApproveTools' as const, tools: [...restored] } } : {}),
    });
  }
  return out;
}

/** Run context for {@link checkToolPolicy}. */
export interface CheckToolPolicyOptions extends SubagentsExclusiveGateOptions {
  /**
   * The path-scope gate strength the run will get, confirmed AFTER degradation
   * (a hard request on a host with no OS sandbox is `soft`). The kept-but-hidden
   * refusal (M18 rule 4) is judged on this strength, because degradation changes
   * the set of hidden groups. Absent or `none` hides nothing.
   */
  pathScope?: PathScopeGateStrength;
}

/** The path fields a run declared — a field counts only when non-empty. */
function declaredPathFields(
  params: Pick<RuntimeExecuteParams, 'allowedPaths' | 'disallowedPaths'>,
): PathScopeField[] {
  const fields: PathScopeField[] = [];
  if (params.allowedPaths !== undefined && params.allowedPaths.length > 0) fields.push('allowedPaths');
  if (params.disallowedPaths !== undefined && params.disallowedPaths.length > 0) fields.push('disallowedPaths');
  return fields;
}

/**
 * The kept-but-hidden groups of a run (M18 rule 4): groups `keepToolGroups`
 * names that path-scope hides at `pathScope` (after layer 1, so a group a deny
 * already removed — requested or added by a deny implication, as
 * {@link resolvePathScopeHiding} subtracts both; e.g. `product-files` implied
 * by a `file-read` or `file-write` deny on claude-code — is never among them,
 * and is reported denied rather than refused) and of which `autoApproveTools` restored
 * no identifier. Each carries the identifiers that could restore it on this
 * adapter — empty where the adapter cannot restore (gemini).
 */
function keptHiddenGroups(
  architecture: string,
  deniedGroups: readonly ToolGroup[],
  params: Pick<
    RuntimeExecuteParams,
    'keepToolGroups' | 'subagentsExclusive' | 'allowedPaths' | 'disallowedPaths' | 'autoApproveTools'
  >,
  pathScope: PathScopeGateStrength | undefined,
): Array<{ group: ToolGroup; restorableWith: string[] }> {
  if (params.keepToolGroups === undefined) return [];
  if (declaredPathFields(params).length === 0) return [];
  const kept = dedupeGroups(params.keepToolGroups);
  const { hidden } = resolvePathScopeHiding(architecture, deniedGroups, {
    pathScope,
    ...(params.subagentsExclusive === true ? { subagentsExclusive: true } : {}),
    ...(params.autoApproveTools !== undefined ? { autoApproveTools: params.autoApproveTools } : {}),
  });
  return hidden
    .filter((h) => kept.includes(h.group) && h.restored.length === 0)
    .map((h) => ({ group: h.group, restorableWith: [...restorableIdentifiers(architecture, h.group)] }));
}

/**
 * The pre-dispatch gate. Returns the error to emit, or `undefined` when the run
 * may proceed.
 *
 * Backed by the same matrix as {@link probeToolGating}, so probe output and the
 * actual refusal can never disagree. Only a group that HAS MEMBERS on the
 * adapter but no primitive (`none`) refuses; a memberless group is accepted as
 * `soft`. There is NO PARTIAL APPLICATION: if any requested group is
 * unenforceable, nothing runs — the remaining enforceable
 * groups are not applied on their own.
 *
 * Path-scope composes in M15's four layers, through the same
 * {@link resolvePathScopeHiding} the probe and the adapters read: (1) the M18
 * deny wins; (2) path-scope hides groups at `options.pathScope`, the strength
 * AFTER degradation, when the run declares `allowedPaths` or
 * `disallowedPaths`; (3) `autoApproveTools` restores single identifiers of a
 * hidden group; (4) the kept-but-hidden refusal — a group `keepToolGroups`
 * names, hidden in layer 2 with no identifier restored in layer 3, refuses the
 * run. One restored identifier suffices. It never fires for
 * `disallowedToolGroups` alone, with both fields absent, or for a kept group
 * layer 1 already denied (a preset, the complement, or an implication such as
 * `shell ⇒ skills` under `keepToolGroups: ['skills']`): that group is denied,
 * not hidden. On an adapter that cannot restore (gemini ignores
 * `autoApproveTools`), a kept-but-hidden group always refuses.
 *
 * Deliberately not exported from the package root: the public M18 surface is
 * `ToolGroup`, `ALL_TOOL_GROUPS`, `PLAN_MODE_DENY_GROUPS`, `probeToolGating` and
 * `AdapterToolPolicyError`. Adapters call this internally so four `execute()`
 * bodies do not each re-derive the same decision.
 */
export function checkToolPolicy(
  architecture: string,
  params: Pick<
    RuntimeExecuteParams,
    | 'disallowedToolGroups'
    | 'keepToolGroups'
    | 'planMode'
    | 'subagentsExclusive'
    | 'subagents'
    | 'allowedPaths'
    | 'disallowedPaths'
    | 'autoApproveTools'
  >,
  options: CheckToolPolicyOptions = {},
): AdapterToolPolicyError | undefined {
  const { groups, unknown, requested } = resolveDeniedGroups(params);
  const exclusiveRefusal = subagentsExclusiveRefusal(architecture, params, options);
  if (!requested && exclusiveRefusal === undefined) return undefined;
  const keptHidden = keptHiddenGroups(architecture, groups, params, options.pathScope);

  // Implied records are always enforceable (rule 1 reports a no-primitive one
  // soft), so the decision rests on the requested groups alone and the error
  // reports only those.
  const reports = requested
    ? probeToolGating(architecture, groups).filter((r) => r.impliedBy === undefined)
    : [];
  const unenforceable = reports.filter((r) => !r.enforceable).map((r) => r.group);
  if (
    unenforceable.length === 0 &&
    unknown.length === 0 &&
    exclusiveRefusal === undefined &&
    keptHidden.length === 0
  ) {
    return undefined;
  }

  return new AdapterToolPolicyError(architecture, {
    unenforceable,
    unknownGroups: unknown,
    enforceable: reports
      .filter((r) => r.enforceable)
      .map((r) => ({ group: r.group, strength: r.strength })),
    ...(exclusiveRefusal !== undefined ? { subagentsExclusive: exclusiveRefusal } : {}),
    ...(keptHidden.length > 0 ? { keptHidden } : {}),
  });
}

/**
 * The claude-code hook-authority switch (M06 L2, probed in M18 L7): whether the
 * unconditional `PreToolUse` hook stays authoritative over `bypassPermissions`
 * and over an `Agent` named in `autoApproveTools` at the pinned SDK, so it can
 * refuse a non-matching `Agent`/`Task` call at call time. Where it is not, a
 * claude-code run with `subagentsExclusive: true` is refused before dispatch.
 *
 * `true`: the definitions-only predicate is wired into the claude-code adapter's
 * unconditional (matcher-less) `PreToolUse` hook, and hooks run in every
 * permission mode. `sdk-surface-probe` leg 6 verifies that a `PreToolUse` deny on
 * `Agent`/`Task` holds under `bypassPermissions` and with `Agent` named in
 * `autoApproveTools` at the pinned SDK; should the leg find it does not hold at
 * a pin, flip this to `false` — the fail-closed value — and every claude-code run
 * with `subagentsExclusive: true` is refused pre-dispatch with
 * `AdapterToolPolicyError` (`subagentsExclusive: 'hook-not-authoritative'`)
 * instead of running with the flag silently inert.
 *
 * This is the single source of truth: `ClaudeCodeAdapter` takes the default of
 * its `subagentsExclusiveHookAuthoritative` field from it.
 */
export const CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE = true;

/** Run context for the `subagentsExclusive` leg of {@link checkToolPolicy}. */
export interface SubagentsExclusiveGateOptions {
  /**
   * Overrides {@link CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE} for
   * this decision. Only adapters reporting `subagentDefinition: true` consult it.
   */
  hookAuthoritative?: boolean;
}

/**
 * Why `subagentsExclusive: true` refuses this run, or `undefined` when it may
 * proceed (or the flag is absent/`false`). Order: a run with no definitions is
 * a `delegation` deny on every adapter, so that reason is reported first; then
 * an adapter that cannot tell a definition from an SDK built-in (keyed on
 * `subagentDefinition`, no separate flag); then the claude-code hook switch.
 * Refuse, never warn: under warn-and-ignore the flag would be silently inert.
 */
function subagentsExclusiveRefusal(
  architecture: string,
  params: Pick<RuntimeExecuteParams, 'subagentsExclusive' | 'subagents'>,
  options: SubagentsExclusiveGateOptions,
): SubagentsExclusiveRefusal | undefined {
  if (params.subagentsExclusive !== true) return undefined;
  if (!params.subagents || params.subagents.length === 0) return 'no-definitions';
  if (!architectureCapabilities(architecture).subagentDefinition) return 'unsupported';
  const authoritative = options.hookAuthoritative ?? CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE;
  if (!authoritative) return 'hook-not-authoritative';
  return undefined;
}

/**
 * Denying `file-read` or `file-write` while `shell` stays available is NOT a
 * filesystem boundary — the shell reaches the same files. Groups are
 * independent (denying `file-write` does not auto-deny `shell`), so the run
 * proceeds; the caller emits exactly one warning per run saying this plainly.
 */
export function isPorousCombination(groups: readonly ToolGroup[]): boolean {
  const denied = new Set(groups);
  return !denied.has('shell') && (denied.has('file-read') || denied.has('file-write'));
}

/** The wording of that warning, shared so all four adapters say the same thing. */
export function porousCombinationWarning(architecture: string, groups: readonly ToolGroup[]): string {
  const fs = groups.filter((g) => g === 'file-read' || g === 'file-write');
  return (
    `${architecture} adapter: ${fs.join(' and ')} ${fs.length > 1 ? 'are' : 'is'} denied while \`shell\` ` +
    'remains available — this is NOT a filesystem boundary. A shell command reaches the same files the ' +
    'denied tools would have. Deny `shell` as well if you need the boundary. The run proceeds.'
  );
}
