// Built-in tool gating (M18) — engine-neutral declaration of which CLASSES of
// built-in capability a run may not use, plus the runtime-confirmable
// gate-strength signal.
//
// Two deliberately-separate layers, mirroring src/path-scope.ts:
//   1. `architectureCapabilities(arch).toolGating` (src/capabilities.ts) — a
//      STATIC flat bool: does this adapter have ANY gating mechanism? It says
//      nothing about coverage or strength, and is `true` on an adapter that can
//      enforce some groups but not others (codex).
//   2. `probeToolGating(arch, groups)` (here) — the per-group RUNTIME signal:
//      is this group enforceable at all, at what strength, and through which
//      documented holes? Synchronous and pre-dispatch ON PURPOSE: a startup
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
 *   inspection, monitoring and stopping, any general-purpose code-execution tool
 *   (a JS REPL is a shell), and invoking a skill, since a skill can drive the
 *   shell.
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
 *   notifications or the harness's own modes rather than the task: plan-mode
 *   transitions, out-of-band messages to the user, findings and feedback
 *   reports, design and project surfaces, onboarding, notifications, skill and
 *   goal proposals, artifacts and push notifications.
 * - `mcp-resources` — the BUILT-INS that list, read or refresh the resources and
 *   tools of connected MCP servers. The tools an MCP server itself serves stay
 *   outside every group.
 *
 * Not a group: the CORE — task tracking, deferred-tool search and the
 * user-input request — is kept under every deny.
 *
 * Widening this union is a breaking change for a consumer that switches on it
 * exhaustively — `delegation` arrived in 0.9.12; `orchestration`,
 * `product-surface` and `mcp-resources` in 0.15.0.
 */
export type ToolGroup =
  | 'shell'
  | 'file-read'
  | 'file-write'
  | 'web'
  | 'delegation'
  | 'orchestration'
  | 'product-surface'
  | 'mcp-resources';

/**
 * The whole {@link ToolGroup} union as an ordered constant — the complete group
 * vocabulary of THIS library version. Anything outside it refuses the run, and
 * `keepToolGroups` resolves against it: every group not kept is denied, so a
 * group added by a later version is denied for every consumer of that field.
 */
export const ALL_TOOL_GROUPS: readonly ToolGroup[] = [
  'shell',
  'file-read',
  'file-write',
  'web',
  'delegation',
  'orchestration',
  'product-surface',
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
 *   MEMBERLESS).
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
   * Set only on a record that exists because of an ADAPTER-LOCAL implication
   * (M18 L2) rather than because the group was requested: names the requesting
   * group(s) or field (`'subagentsExclusive'`) that imply it. Absent on every
   * requested group. Carried on claude-code (`orchestration` follows the
   * capability denies, `delegation` and `subagentsExclusive`) and opencode
   * (`file-read` implies `delegation`).
   */
  impliedBy?: string[];
}

/** Optional run context for {@link probeToolGating}. */
export interface ProbeToolGatingOptions {
  /**
   * M06 definitions-only delegation. On claude-code it implies an
   * `orchestration` deny; it implies nothing on any other adapter.
   */
  subagentsExclusive?: boolean;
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
  'file-read': NONE,
  // 'read-only' is an OS sandbox posture: writes are blocked even from the
  // shell, which is why this is hard rather than soft. It is HARD BUT COARSE —
  // reads and the shell stay live — which the porous-combination warning says
  // out loud on every run that denies file-write without denying shell.
  'file-write': { strength: 'hard', escapeSurfaces: [] },
  web: { strength: 'hard', escapeSurfaces: [] },
  // Codex has no subagent concept, no orchestrator, no product-surface and no
  // MCP-resource built-ins at its pin: nothing to remove, so a deny is accepted
  // (a loosening — `delegation` used to refuse).
  delegation: MEMBERLESS,
  orchestration: MEMBERLESS,
  'product-surface': MEMBERLESS,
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
  'file-read': { strength: 'hard', escapeSurfaces: [] },
  'file-write': { strength: 'hard', escapeSurfaces: [] },
  web: { strength: 'hard', escapeSurfaces: [] },
  // The `task` bucket. Adapter-local rule: denying `file-read` ALSO denies this
  // group on opencode, because the server folds delegation into the read
  // permission — see src/adapters/opencode.ts.
  delegation: { strength: 'hard', escapeSurfaces: [] },
  orchestration: MEMBERLESS,
  'product-surface': MEMBERLESS,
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
  'mcp-resources': MEMBERLESS,
};

/** No known primitive — every group refuses. The safe default for a custom
 *  architecture the library has never heard of. */
const UNKNOWN_MATRIX: GroupMatrix = {
  shell: NONE,
  'file-read': NONE,
  'file-write': NONE,
  web: NONE,
  delegation: NONE,
  orchestration: NONE,
  'product-surface': NONE,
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

/** Groups whose deny implies `orchestration` on claude-code (M18 L2, A01). */
const CLAUDE_CODE_ORCHESTRATION_TRIGGERS: readonly ToolGroup[] = [
  'delegation',
  'shell',
  'file-read',
  'file-write',
  'web',
];

/**
 * The adapter-local implication hook: the groups an adapter denies IN ADDITION
 * to the requested ones, each with what implies it. Per-architecture on
 * purpose — M18 forbids making either implication universal.
 *
 * - claude-code family: `orchestration` is implied by a deny of any of
 *   `delegation`, `shell`, `file-read`, `file-write`, `web`, or by
 *   `subagentsExclusive` — agents launched by orchestration sit outside
 *   deny-propagation and the exclusivity check, so they would launder the deny.
 * - opencode family: `delegation` is implied by `file-read`, through the same
 *   `opencodeEffectiveDeniedGroups` the adapter builds its permission map from,
 *   so the probe and the enforced buckets cannot disagree.
 */
function impliedGroups(
  architecture: string,
  requested: readonly ToolGroup[],
  options: ProbeToolGatingOptions,
): Array<{ group: ToolGroup; impliedBy: string[] }> {
  switch (architecture) {
    case 'claude-code':
    case 'claude-code-ollama':
    case 'claude-code-minimax': {
      if (requested.includes('orchestration')) return [];
      const impliedBy: string[] = requested.filter((g) => CLAUDE_CODE_ORCHESTRATION_TRIGGERS.includes(g));
      if (options.subagentsExclusive) impliedBy.push('subagentsExclusive');
      return impliedBy.length > 0 ? [{ group: 'orchestration', impliedBy }] : [];
    }
    case 'opencode':
    case 'opencode-openrouter':
      return opencodeEffectiveDeniedGroups(requested)
        .filter((g) => !requested.includes(g))
        .map((group) => ({ group, impliedBy: ['file-read'] }));
    default:
      return [];
  }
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
 * collapsed), followed by one record per group an adapter-local implication
 * adds, each carrying `impliedBy`. Unknown group strings are not reported here;
 * they are a refusal, surfaced through {@link checkToolPolicy}.
 *
 * The optional third argument carries run context an implication keys on
 * (`subagentsExclusive`); the two-argument form is unchanged in meaning.
 */
export function probeToolGating(
  architecture: string,
  requestedGroups: readonly ToolGroup[],
  options: ProbeToolGatingOptions = {},
): ToolGatingReport[] {
  const matrix = matrixFor(architecture);
  const requested: ToolGroup[] = [];
  for (const group of requestedGroups) {
    if (isToolGroup(group) && !requested.includes(group)) requested.push(group);
  }
  const record = (group: ToolGroup): ToolGatingReport => {
    const { strength, escapeSurfaces } = matrix[group];
    return { group, enforceable: strength !== 'none', strength, escapeSurfaces: [...escapeSurfaces] };
  };
  const out = requested.map(record);
  for (const { group, impliedBy } of impliedGroups(architecture, requested, options)) {
    out.push({ ...record(group), impliedBy: [...impliedBy] });
  }
  return out;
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
 * Deliberately not exported from the package root: the public M18 surface is
 * `ToolGroup`, `ALL_TOOL_GROUPS`, `PLAN_MODE_DENY_GROUPS`, `probeToolGating` and
 * `AdapterToolPolicyError`. Adapters call this internally so four `execute()`
 * bodies do not each re-derive the same decision.
 */
export function checkToolPolicy(
  architecture: string,
  params: Pick<
    RuntimeExecuteParams,
    'disallowedToolGroups' | 'keepToolGroups' | 'planMode' | 'subagentsExclusive' | 'subagents'
  >,
  options: SubagentsExclusiveGateOptions = {},
): AdapterToolPolicyError | undefined {
  const { groups, unknown, requested } = resolveDeniedGroups(params);
  const exclusiveRefusal = subagentsExclusiveRefusal(architecture, params, options);
  if (!requested && exclusiveRefusal === undefined) return undefined;

  // Implied records are always enforceable where they arise, so the decision
  // rests on the requested groups alone and the error reports only those.
  const reports = requested
    ? probeToolGating(architecture, groups).filter((r) => r.impliedBy === undefined)
    : [];
  const unenforceable = reports.filter((r) => !r.enforceable).map((r) => r.group);
  if (unenforceable.length === 0 && unknown.length === 0 && exclusiveRefusal === undefined) return undefined;

  return new AdapterToolPolicyError(architecture, {
    unenforceable,
    unknownGroups: unknown,
    enforceable: reports
      .filter((r) => r.enforceable)
      .map((r) => ({ group: r.group, strength: r.strength })),
    ...(exclusiveRefusal !== undefined ? { subagentsExclusive: exclusiveRefusal } : {}),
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
