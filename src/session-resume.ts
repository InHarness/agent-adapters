// Session-resume constraints — declarative, stateless metadata describing which
// inputs CANNOT change once a session has started (i.e. across turns of a resumed
// session via `RuntimeExecuteParams.resumeSessionId`).
//
// Why this exists: adapters are single-use and stateless — they hold no record of
// the configuration a session was originally created with, so they cannot validate
// or enforce consistency at runtime. The Anthropic API, however, enforces it hard:
// the `thinking`/`redacted_thinking` blocks of the latest assistant message must be
// returned byte-identical on the next turn, so resuming with a different thinking /
// reasoning / model configuration fails with:
//   400 ... `thinking` blocks in the latest assistant message cannot be modified.
// Other SDKs are more forgiving, but switching model or reasoning mid-thread is
// wrong there too.
//
// The library's job is therefore purely declarative: expose WHICH fields are
// immutable so the consumer — the only party that holds the session's original
// config and the live thread state — can either lock those controls in its UI once
// a thread is active, or treat a change as a request to start a NEW session.
//
// Source of truth is the per-architecture `ArchOption` schema in `options.ts`
// (`resumeImmutable` flag). A few top-level `RuntimeExecuteParams` fields are not
// arch options but are always session-immutable, handled here directly: `model`
// (thinking-block binding), the path-scope fields `allowedPaths`/`disallowedPaths`
// (a sandbox must not be re-scoped mid-session), the tool-gating fields
// `disallowedToolGroups`/`keepToolGroups` (M18) and the definitions-only
// delegation switch `subagentsExclusive` with, while it is `true`, the set of
// `subagents` definition names (M06).

import { getArchitectureOptions } from './options.js';
import { resolveDeniedGroups } from './tool-groups.js';
import type { ToolGroup } from './tool-groups.js';
import type { SubagentDefinition } from './types.js';

/** A field that must not change across turns of a resumed session. */
export interface ResumeFieldConstraint {
  /**
   * Dotted path of the field within {@link RuntimeExecuteParams}: a top-level
   * field name (`'model'`, `'allowedPaths'`, `'keepToolGroups'`, `'subagents'`, …)
   * or `'architectureConfig.<key>'`.
   */
  path: string;
  /** Human-readable reason — suitable for UI tooltips / disabled-field hints / logs. */
  reason: string;
}

/** A subset of {@link RuntimeExecuteParams} sufficient to diff resume-critical fields. */
export interface ResumeConfigSnapshot {
  model?: string;
  architectureConfig?: Record<string, unknown>;
  /** Filesystem path scope — frozen for a session's lifetime (see below). */
  allowedPaths?: string[];
  disallowedPaths?: string[];
  /** Built-in tool gating (M18) — frozen for a session's lifetime (see below). */
  disallowedToolGroups?: ToolGroup[];
  /**
   * Included because it is a PRESET over `disallowedToolGroups`, not a field of
   * its own: flipping it changes the effective deny-groups, and the check below
   * compares effective values. That is how a `planMode` flip surfaces as a
   * violation with no special case.
   */
  planMode?: boolean;
  /**
   * The allow-shaped tool-gating input (M18) — frozen for a session's lifetime
   * and compared AS GIVEN, not after desugaring into deny-groups. Unlike every
   * other field, presence matters: adding, removing or omitting it on resume is
   * a violation even when the resulting deny set would be the same. See
   * {@link findResumeViolations}.
   */
  keepToolGroups?: ToolGroup[];
  /** Definitions-only delegation (M06) — frozen for a session's lifetime. */
  subagentsExclusive?: boolean;
  /**
   * Subagent definitions; only their `name`s are read. While
   * {@link subagentsExclusive} is `true` the set of names is frozen — a
   * definition's body may change, its name may not appear or vanish. Passing the
   * full {@link SubagentDefinition}s from `RuntimeExecuteParams` works as is.
   */
  subagents?: ReadonlyArray<Pick<SubagentDefinition, 'name'>>;
}

// Path-scope fields are top-level (not arch options) and immutable on resume for
// every architecture: a sandbox must not be re-scoped mid-session — to change the
// scope, the consumer forks a NEW session.
const PATH_SCOPE_IMMUTABLE_REASON =
  'Filesystem path scope is fixed for a session’s lifetime; a sandbox must not be re-scoped mid-session. Start a new session to change it.';

const PATH_SCOPE_CONSTRAINTS: ResumeFieldConstraint[] = [
  { path: 'allowedPaths', reason: PATH_SCOPE_IMMUTABLE_REASON },
  { path: 'disallowedPaths', reason: PATH_SCOPE_IMMUTABLE_REASON },
];

// Tool gating (M18) is immutable for the same reason path scope is, one step
// further in: path scope bounds WHERE filesystem access happens, tool gating
// removes WHETHER a tool class exists at all. A resume that quietly hands the
// shell back is the same class of failure as one that widens the sandbox.
//
// The compared value is the EFFECTIVE set (preset ∪ explicit), so flipping
// `planMode` — which desugars into deny-groups — is a violation through this
// same field-level check, with no special case for it.
const TOOL_GATING_IMMUTABLE_REASON =
  'Built-in tool gating is fixed for a session’s lifetime; a capability gate must not shrink or grow mid-session. Start a new session to change it. (Flipping `planMode` changes this set, because plan mode is a preset over it.)';

// `keepToolGroups` is compared as given (see valueAtPath), so its reason says
// so: an equal resulting deny set does not excuse a changed keep-list.
const KEEP_TOOL_GROUPS_IMMUTABLE_REASON =
  'The kept tool groups are fixed for a session’s lifetime and compared as given; adding, removing or changing `keepToolGroups` on resume is refused even when the resulting deny set would be the same. Start a new session to change it.';

const TOOL_GATING_CONSTRAINTS: ResumeFieldConstraint[] = [
  { path: 'disallowedToolGroups', reason: TOOL_GATING_IMMUTABLE_REASON },
  { path: 'keepToolGroups', reason: KEEP_TOOL_GROUPS_IMMUTABLE_REASON },
];

// Definitions-only delegation (M06) is a capability gate too: switching it off
// mid-session would let built-in helper types spawn again, and while it is on,
// a definition name that appears or vanishes changes what may be spawned.
const SUBAGENTS_EXCLUSIVE_IMMUTABLE_REASON =
  'Definitions-only delegation (`subagentsExclusive`) is fixed for a session’s lifetime; a capability gate must not shrink or grow mid-session. Start a new session to change it.';
const SUBAGENT_NAMES_IMMUTABLE_REASON =
  'While `subagentsExclusive` is on, the set of subagent definition names is fixed for a session’s lifetime; a definition’s body may change, but a name may not appear or vanish. Start a new session to change it.';

const SUBAGENTS_CONSTRAINTS: ResumeFieldConstraint[] = [
  { path: 'subagentsExclusive', reason: SUBAGENTS_EXCLUSIVE_IMMUTABLE_REASON },
  { path: 'subagents', reason: SUBAGENT_NAMES_IMMUTABLE_REASON },
];

// Paths whose PRESENCE is part of the compared value: a field given on one side
// and absent on the other is a violation, instead of the usual "absent = not
// being changed".
const PRESENCE_COMPARED_PATHS: ReadonlySet<string> = new Set(['keepToolGroups']);

const MODEL_IMMUTABLE_REASON: Record<string, string> = {
  'claude-code':
    'Thinking blocks are cryptographically bound to the model that produced them; switching models on resume makes Anthropic reject the request. Start a new session to change the model.',
  codex: 'A Codex thread is tied to its model; resume reuses it. Start a new session to change the model.',
  gemini:
    'Conversation history is tied to the originating model; start a new session to change the model.',
  opencode: 'An OpenCode session is bound to its provider/model; start a new session to change the model.',
};

function modelConstraint(architecture: string): ResumeFieldConstraint {
  return {
    path: 'model',
    reason:
      MODEL_IMMUTABLE_REASON[architecture] ??
      'Model is fixed for the lifetime of a session; changing it requires a new session.',
  };
}

/**
 * The fields that cannot change once a session has started, for the given
 * architecture. `model` is always included; the rest are derived from the
 * `resumeImmutable` flag on the architecture's {@link ArchOption} schema.
 *
 * Intended for UIs: disable these controls when `resumeSessionId` is set (a thread
 * is active), or surface them as "changing this starts a new conversation".
 */
export function getSessionResumeConstraints(architecture: string): ResumeFieldConstraint[] {
  const immutableOptions = getArchitectureOptions(architecture)
    .filter((o) => o.resumeImmutable)
    .map<ResumeFieldConstraint>((o) => ({
      path: `architectureConfig.${o.key}`,
      reason:
        o.resumeImmutableReason ??
        `"${o.label}" is fixed once a session has started; changing it requires a new session.`,
    }));
  return [modelConstraint(architecture), ...PATH_SCOPE_CONSTRAINTS,
    ...TOOL_GATING_CONSTRAINTS, ...SUBAGENTS_CONSTRAINTS, ...immutableOptions];
}

/**
 * Whether the field at `path` (`'model'` or `'architectureConfig.<key>'`) may be
 * changed on a resumed session for the given architecture.
 */
export function isSessionFieldMutable(architecture: string, path: string): boolean {
  return !getSessionResumeConstraints(architecture).some((c) => c.path === path);
}

function valueAtPath(path: string, snapshot: ResumeConfigSnapshot): unknown {
  if (path === 'model') return snapshot.model;
  if (path === 'allowedPaths') return snapshot.allowedPaths;
  if (path === 'disallowedPaths') return snapshot.disallowedPaths;
  if (path === 'disallowedToolGroups') {
    // Compare the EFFECTIVE set (preset ∪ explicit), not the raw field — see
    // TOOL_GATING_CONSTRAINTS.
    //
    // Presence is decided by whether the CONSUMER SAID ANYTHING, not by whether
    // the resolved set is non-empty. `planMode: false` and
    // `disallowedToolGroups: []` are statements — they resolve to the empty set,
    // which must compare UNEQUAL to a previous non-empty one. Were emptiness
    // treated as absence, turning plan mode off on resume would hand the shell
    // back silently, which is exactly the failure this constraint exists to
    // prevent. A snapshot that mentions neither field stays unconstrained, so a
    // session that never gated tools is unaffected.
    //
    // `keepToolGroups` desugars into this set as well, so giving it counts as
    // saying something. Groups an adapter denies by IMPLICATION (M18 L2, e.g.
    // `orchestration` on claude-code) are not part of the resolved set: they are
    // derived afresh on every run from the compared fields and never compared.
    if (
      snapshot.disallowedToolGroups === undefined &&
      snapshot.planMode === undefined &&
      snapshot.keepToolGroups === undefined
    ) {
      return undefined;
    }
    return resolveDeniedGroups(snapshot).groups;
  }
  if (path === 'keepToolGroups') {
    // Compared AS GIVEN — the deduplicated set the consumer wrote, order
    // insignificant — never after desugaring into deny-groups.
    if (snapshot.keepToolGroups === undefined) return undefined;
    return [...new Set<string>(snapshot.keepToolGroups)].sort();
  }
  if (path === 'subagentsExclusive') return snapshot.subagentsExclusive;
  if (path === 'subagents') {
    // Only frozen while definitions-only delegation is on; compared by name
    // only, as a sorted set. An absent list under `subagentsExclusive: true`
    // reads as no names (the run itself would be refused pre-dispatch).
    if (snapshot.subagentsExclusive !== true) return undefined;
    return [...new Set((snapshot.subagents ?? []).map((s) => s.name))].sort();
  }
  if (path.startsWith('architectureConfig.')) {
    return snapshot.architectureConfig?.[path.slice('architectureConfig.'.length)];
  }
  return undefined;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  // ArchOption-backed values are primitives, but architectureConfig is untyped —
  // fall back to structural compare so objects/arrays don't false-positive.
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Diff two configs (the one the session was created with vs. the one about to be
 * used on a resumed turn) and return the immutable fields that actually changed.
 *
 * The consumer holds both snapshots — it built `original` for turn 1 and `next`
 * from current UI state — so this is a pure function with no library-side state.
 * A non-empty result means: either reuse the original values, lock those controls,
 * or start a NEW session instead of resuming.
 *
 * Semantics: a field is only flagged when it is present on BOTH sides and the
 * values differ. A field absent on either side is treated as "not being changed"
 * (no violation), so partial configs don't produce false positives.
 *
 * Exception — `keepToolGroups`: it is compared as given (the deduplicated set,
 * order insignificant), and its PRESENCE is part of the value. Given on one side
 * and absent on the other is a violation, even when the resulting deny set
 * would be the same, e.g. `{ disallowedToolGroups: ['shell'] }` resumed as
 * `{ keepToolGroups: <every group but shell> }`.
 *
 * `subagentsExclusive` is compared like any other field; while it is `true` on
 * both sides, the sorted set of `subagents` definition names is compared too.
 * Groups an adapter denies by implication are never compared.
 */
export function findResumeViolations(
  architecture: string,
  original: ResumeConfigSnapshot,
  next: ResumeConfigSnapshot,
): ResumeFieldConstraint[] {
  const violations: ResumeFieldConstraint[] = [];
  for (const constraint of getSessionResumeConstraints(architecture)) {
    const a = valueAtPath(constraint.path, original);
    const b = valueAtPath(constraint.path, next);
    const changed = PRESENCE_COMPARED_PATHS.has(constraint.path)
      ? (a === undefined) !== (b === undefined) ||
        (a !== undefined && b !== undefined && !valuesEqual(a, b))
      : a !== undefined && b !== undefined && !valuesEqual(a, b);
    if (changed) {
      violations.push(constraint);
    }
  }
  return violations;
}
