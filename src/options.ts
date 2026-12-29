// Architecture-specific option schemas — declarative metadata consumed by UIs
// (e.g. @inharness/agent-chat) to render per-architecture form fields on top of
// the generic advanced options (cwd, systemPrompt, maxTurns).
//
// Source of truth: keys here must match what the adapter actually reads from
// `architectureConfig` inside its `execute()`. Credentials (*_apiKey) are
// intentionally omitted — API keys belong in server env, not client forms.
//
// Exception: `context_window_override` is UI-only metadata — adapters do not
// read it. It lets the UI display a correct usage % for pass-through model IDs
// and runtime-configurable windows (Ollama num_ctx, custom providers).

export type ArchOptionType = 'string' | 'number' | 'boolean' | 'select';

export interface ArchOption {
  key: string;
  label: string;
  type: ArchOptionType;
  scope: 'global' | 'architecture';
  description?: string;
  default?: unknown;
  values?: string[];
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number;
  /** Show this option only when another option's value matches. UI predicate — adapters ignore. */
  visibleWhen?: { key: string; equals: unknown | unknown[] };
  /** Per-model-alias overrides. Merged over the base option when the given model is selected. UI hint — adapters ignore. */
  modelOverrides?: Record<string, Partial<Pick<ArchOption, 'values' | 'default' | 'description'>>>;
  /**
   * When true, this option cannot change once a session has started — every turn
   * of a resumed session (`resumeSessionId`) must reuse the value the session was
   * created with. Reasoning/thinking settings are the canonical case: e.g. Anthropic
   * rejects a resumed turn whose `thinking` config differs from the one that produced
   * the prior assistant message's (immutable) thinking blocks.
   *
   * UIs should disable this field once a thread is active, or treat a change as a
   * request to start a NEW session. See {@link getSessionResumeConstraints} and
   * {@link findResumeViolations} in `session-resume.ts`. Adapters do not enforce
   * this at runtime — they are stateless and hold no record of the original config.
   */
  resumeImmutable?: boolean;
  /** Human-readable reason shown in UI/logs when {@link resumeImmutable} is true. */
  resumeImmutableReason?: string;
}

export const GLOBAL_OPTIONS: ArchOption[] = [
  {
    key: 'debug',
    label: 'Debug',
    type: 'boolean',
    scope: 'global',
    default: false,
    description: 'Enable adapter-level debug mode (verbose logging / debug config).',
  },
  {
    key: 'context_window_override',
    label: 'Context window (tokens)',
    type: 'number',
    scope: 'global',
    min: 1000,
    placeholder: 'auto',
    description:
      'UI-only: override the auto-detected context window size for the usage indicator. Useful for Ollama (num_ctx) or pass-through model IDs. Adapters ignore this value.',
  },
];

export const CLAUDE_CODE_OPTIONS: ArchOption[] = [
  {
    key: 'claude_thinking',
    label: 'Thinking',
    type: 'select',
    scope: 'architecture',
    values: ['adaptive', 'enabled'],
    description: 'Extended thinking mode. "adaptive" — model decides budget. "enabled" — fixed budget (see below).',
    resumeImmutable: true,
    resumeImmutableReason:
      'Thinking mode is locked once a session has started. The prior assistant turn\'s thinking blocks are immutable; resuming with a different thinking config makes Anthropic reject the request (400 "thinking blocks cannot be modified"). Start a new session to change it.',
    // A view of `models.ts:ADAPTIVE_THINKING_ONLY`, keyed by alias rather than
    // resolved id. `models.test.ts` pins the two lists together — a member
    // missing here leaves the UI offering a budget the model rejects at 400.
    modelOverrides: {
      'fable-5.1': {
        values: ['adaptive'],
        description: 'Fable 5.1 supports adaptive thinking only (fixed budget not allowed).',
      },
      'opus-5.6': {
        values: ['adaptive'],
        description: 'Opus 5.6 supports adaptive thinking only — always on, cannot be disabled at any effort.',
      },
      'sonnet-5.6': {
        values: ['adaptive'],
        description: 'Sonnet 5.6 supports adaptive thinking only — always on, cannot be disabled at any effort.',
      },
      'opus-5.5': {
        values: ['adaptive'],
        description: 'Opus 5.5 supports adaptive thinking only — always on, cannot be disabled at any effort.',
      },
      'fable-5': {
        values: ['adaptive'],
        description: 'Fable 5 supports adaptive thinking only (fixed budget not allowed).',
      },
      'sonnet-5': {
        values: ['adaptive'],
        description: 'Sonnet 5 supports adaptive thinking only (fixed budget not allowed).',
      },
      'opus-5': {
        values: ['adaptive'],
        description: 'Opus 5 supports adaptive thinking only (fixed budget not allowed).',
      },
      'opus-4.8': {
        values: ['adaptive'],
        description: 'Opus 4.8 supports adaptive thinking only (fixed budget not allowed).',
      },
      'opus-4.7': {
        values: ['adaptive'],
        description: 'Opus 4.7 supports adaptive thinking only (fixed budget not allowed).',
      },
      'opus-4.6': {
        values: ['adaptive'],
        description: 'Opus 4.6 supports adaptive thinking only (fixed budget not allowed).',
      },
    },
  },
  {
    key: 'claude_thinking_budget',
    label: 'Thinking budget (tokens)',
    type: 'number',
    scope: 'architecture',
    min: 1024,
    placeholder: 'e.g. 5000',
    description: 'Token budget for thinking. Used only when mode = enabled (ignored for adaptive).',
    visibleWhen: { key: 'claude_thinking', equals: 'enabled' },
    resumeImmutable: true,
    resumeImmutableReason:
      'Thinking budget is locked once a session has started — it shaped the prior turn\'s immutable thinking blocks. Start a new session to change it.',
  },
  {
    key: 'claude_effort',
    label: 'Effort',
    type: 'select',
    scope: 'architecture',
    values: ['low', 'medium', 'high'],
    default: 'high',
    description: 'Reasoning effort level. "high" is the SDK default.',
    resumeImmutable: true,
    resumeImmutableReason:
      'Reasoning effort is locked once a session has started — it shaped the prior turn\'s immutable thinking blocks. Start a new session to change it.',
    modelOverrides: {
      // Silent-regression trap: Opus 5.5's own default effort is `medium`, one level
      // below every other model (Opus 5 included). The adapter never sends `effort`
      // unless configured, so switching the model id alone drops a level.
      'opus-5.5': {
        default: 'medium',
        description: 'Reasoning effort level. Opus 5.5 defaults to "medium" (every other model defaults to "high").',
      },
      'opus-4.8': {
        values: ['low', 'medium', 'high', 'max'],
        description: 'Reasoning effort level. Opus 4.8 additionally supports "max".',
      },
      'opus-4.6': {
        values: ['low', 'medium', 'high', 'max'],
        description: 'Reasoning effort level. Opus 4.6 additionally supports "max".',
      },
    },
  },
  {
    key: 'claude_usePreset',
    label: 'Use Claude Code preset',
    type: 'boolean',
    scope: 'architecture',
    default: true,
    description: 'Use the built-in claude_code system-prompt preset (System prompt field is appended).',
  },
  {
    key: 'claude_disallowBackgroundBash',
    label: 'Disallow background Bash',
    type: 'boolean',
    scope: 'architecture',
    default: false,
    description:
      'Forbid backgrounded shell commands (Bash run_in_background), forcing them to run synchronously inside the turn. ' +
      'Use when a turn must not outlive its result — strict per-turn billing or a hard wall-clock budget.',
  },
  {
    key: 'claude_backgroundGraceMs',
    label: 'Background wake-up grace (ms)',
    type: 'number',
    scope: 'architecture',
    default: 15000,
    min: 1000,
    max: 120000,
    step: 1000,
    description:
      'How long the session stays open after background work settles, waiting for the engine to wake the model (M17). ' +
      'Paid as dead time at the end of any run that started a task — the consumer already has its result, only the ' +
      'stream stays open. Lower it to shorten that tail; below ~5s risks cutting off a wake-up that was really coming. ' +
      'Set to null to skip the wait entirely — the session then ends as soon as the work has settled; a 0 or a ' +
      'negative is read as a mistake and falls back to the default.',
  },
  {
    key: 'claude_backgroundHoldCapMs',
    label: 'Background hold cap (ms)',
    type: 'number',
    scope: 'architecture',
    default: 90000,
    min: 5000,
    max: 600000,
    step: 5000,
    description:
      'Cap on holding the session for unsettled tracked work (a backgrounded `sleep 3600`, a subagent that outlives ' +
      'its turn). Expires after this long with no lifecycle event (started / progress / completed) from any tracked ' +
      'unit — a background task or a held subagent. Only those re-arm it; engine heartbeats and subagent token ' +
      'output do not. One timer shared by all tracked units: a build or subagent that keeps reporting progress is ' +
      'not cut off, while work that goes silent for the whole cap is. subagentTimeoutMs is a separate, per-subagent ' +
      'silence bound that runs whether or not the session is parked. Expiry ENDS the run with a typed ' +
      'AdapterBackgroundHoldExpiredError; it never leaves the session open with a closed control channel. 90s is the ' +
      'measured starting point. If you apply a timeout to the stream, raise it and this cap together, never either ' +
      'alone — the cap must stay below it, or the run is rejected before that error is emitted. ' +
      'Set to null to disarm the cap and let your own timeoutMs be the only bound; a 0 or a negative is read as a ' +
      'mistake and falls back to the default.',
  },
];

export const CODEX_OPTIONS: ArchOption[] = [
  {
    key: 'codex_sandboxMode',
    label: 'Sandbox mode',
    type: 'select',
    scope: 'architecture',
    values: ['read-only', 'workspace-write'],
    default: 'workspace-write',
    description: 'Filesystem sandbox policy.',
  },
  {
    key: 'codex_reasoningEffort',
    label: 'Reasoning effort',
    type: 'select',
    scope: 'architecture',
    values: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    description: 'Model reasoning effort.',
    resumeImmutable: true,
    resumeImmutableReason:
      'Reasoning effort is fixed for the lifetime of a Codex thread; resume reuses the thread\'s original setting. Start a new session to change it.',
  },
  {
    key: 'codex_baseUrl',
    label: 'Base URL',
    type: 'string',
    scope: 'architecture',
    placeholder: 'https://api.openai.com/v1',
    description: 'Override OpenAI-compatible endpoint.',
  },
];

export const OPENCODE_OPTIONS: ArchOption[] = [
  {
    key: 'opencode_temperature',
    label: 'Temperature',
    type: 'number',
    scope: 'architecture',
    min: 0,
    max: 2,
    step: 0.1,
    description: 'Sampling temperature.',
  },
  {
    key: 'opencode_topP',
    label: 'Top P',
    type: 'number',
    scope: 'architecture',
    min: 0,
    max: 1,
    step: 0.05,
    description: 'Nucleus sampling cutoff.',
  },
  {
    key: 'opencode_baseUrl',
    label: 'Base URL',
    type: 'string',
    scope: 'architecture',
    placeholder: 'https://openrouter.ai/api/v1',
    description: 'Override provider endpoint.',
  },
];

export const GEMINI_OPTIONS: ArchOption[] = [
  {
    key: 'gemini_thinkingBudget',
    label: 'Thinking budget',
    type: 'number',
    scope: 'architecture',
    min: 0,
    description: 'Max thinking tokens (takes precedence over level).',
    resumeImmutable: true,
    resumeImmutableReason:
      'Thinking budget is tied to the resumed conversation history; keep it constant across turns or start a new session.',
  },
  {
    key: 'gemini_thinkingLevel',
    label: 'Thinking level',
    type: 'select',
    scope: 'architecture',
    values: ['low', 'medium', 'high'],
    description: 'Thinking effort (ignored when budget is set).',
    resumeImmutable: true,
    resumeImmutableReason:
      'Thinking level is tied to the resumed conversation history; keep it constant across turns or start a new session.',
  },
  {
    key: 'gemini_temperature',
    label: 'Temperature',
    type: 'number',
    scope: 'architecture',
    min: 0,
    max: 2,
    step: 0.1,
  },
  {
    key: 'gemini_topP',
    label: 'Top P',
    type: 'number',
    scope: 'architecture',
    min: 0,
    max: 1,
    step: 0.05,
  },
  {
    key: 'gemini_topK',
    label: 'Top K',
    type: 'number',
    scope: 'architecture',
    min: 0,
    step: 1,
  },
  {
    key: 'gemini_approvalMode',
    label: 'Approval mode',
    type: 'select',
    scope: 'architecture',
    values: ['default', 'autoEdit', 'yolo', 'plan'],
    default: 'yolo',
    description:
      'Tool-approval policy. "yolo" auto-approves all tools (needed for headless runs). "plan" = read-only. "autoEdit" = auto-approve edits, ask for shell. "default" = ask for everything (headless blocks).',
  },
];

const OPTIONS_BY_ARCHITECTURE: Record<string, ArchOption[]> = {
  'claude-code': CLAUDE_CODE_OPTIONS,
  'claude-code-ollama': CLAUDE_CODE_OPTIONS,
  'claude-code-minimax': CLAUDE_CODE_OPTIONS,
  codex: CODEX_OPTIONS,
  opencode: OPENCODE_OPTIONS,
  'opencode-openrouter': OPENCODE_OPTIONS,
  gemini: GEMINI_OPTIONS,
};

export function getArchitectureOptions(architecture: string): ArchOption[] {
  return [...GLOBAL_OPTIONS, ...(OPTIONS_BY_ARCHITECTURE[architecture] ?? [])];
}
