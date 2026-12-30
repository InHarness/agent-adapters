// @inharness-ai/agent-adapters — main entry point

// Types
export type {
  ContentBlock,
  ImageInput,
  NormalizedMessage,
  UsageStats,
  TodoItem,
  UnifiedEvent,
  BackgroundTaskType,
  BackgroundTaskRef,
  BuiltinArchitecture,
  Architecture,
  McpServerConfig,
  McpStdioServerConfig,
  McpSseServerConfig,
  McpHttpServerConfig,
  McpSdkServerConfig,
  RuntimeExecuteParams,
  RuntimeAdapter,
  AdapterFactory,
  InlineSkill,
  SubagentDefinition,
  SubagentStatus,
  ProviderConfig,
  ProviderPreset,
  ContractAssertion,
  ContractResult,
  ElicitationRequest,
  ElicitationResponse,
  ElicitationHandler,
  UserInputSource,
  UserInputOption,
  UserInputQuestion,
  UserInputRequest,
  UserInputResponse,
  UserInputHandler,
} from './types.js';

// Errors
export {
  AdapterError,
  AdapterInitError,
  AdapterTimeoutError,
  AdapterIdleTimeoutError,
  AdapterToolCallTimeoutError,
  AdapterSubagentTimeoutError,
  AdapterAbortError,
  AdapterBackgroundHoldExpiredError,
  AdapterToolPolicyError,
} from './types.js';

// Adapters
export { ClaudeCodeAdapter } from './adapters/claude-code.js';
export { CodexAdapter } from './adapters/codex.js';
export { OpencodeAdapter, isOpencodeAvailable } from './adapters/opencode.js';
export { GeminiAdapter } from './adapters/gemini.js';

// Factory
export { createAdapter, registerAdapter, listArchitectures } from './factory.js';

// Observer
export type { StreamObserver, ConsoleObserverOptions, CompactEventPayload } from './observer.js';
export { dispatchEvent, observeStream, createConsoleObserver } from './observer.js';

// MCP server builder
export { createMcpServer, mcpTool } from './mcp.js';
export type {
  McpToolDefinition,
  McpToolHandler,
  McpToolResult,
  CreateMcpServerOptions,
  McpServerInstance,
} from './mcp.js';

// Providers
export { registerProvider, resolveProvider, listProviders } from './providers/index.js';
export { minimaxProvider } from './providers/minimax.js';
export { ollamaProvider } from './providers/ollama.js';
export { openrouterProvider } from './providers/openrouter.js';

// Models
export type {
  ClaudeCodeModel,
  ClaudeCodeOllamaModel,
  ClaudeCodeMinimaxModel,
  CodexModel,
  OpencodeOpenrouterModel,
  GeminiModel,
  ArchitectureModelMap,
  ArchitectureWithModels,
} from './models.js';
export {
  MODEL_ALIASES,
  ADAPTIVE_THINKING_ONLY,
  MODEL_CONTEXT_WINDOWS,
  resolveModel,
  getModelsForArchitecture,
  getModelContextWindow,
} from './models.js';

// Utilities
export { collectEvents, filterByType, takeUntilResult, splitBySubagent, extractText } from './utils.js';

// Usage aggregation
export { addUsage, sumUsage, sumUsageFromEvents, subtractUsage, contextSize } from './usage.js';

// Architecture-specific option schemas
export type { ArchOption, ArchOptionType } from './options.js';
export {
  getArchitectureOptions,
  GLOBAL_OPTIONS,
  CLAUDE_CODE_OPTIONS,
  CODEX_OPTIONS,
  OPENCODE_OPTIONS,
  GEMINI_OPTIONS,
} from './options.js';

// Architecture capability discovery (e.g. mid-turn message push support)
export type { ArchitectureCapabilities } from './capabilities.js';
export { architectureCapabilities } from './capabilities.js';

// Filesystem path scoping — runtime gate-strength signal + helpers
export type { PathScopeStrength, ResolvedPathScope, ClaudeSandboxConfig } from './path-scope.js';
export {
  probePathScope,
  normalizePaths,
  isPathScopeRequested,
  detectOsSandbox,
  getClaudeSandboxConfig,
} from './path-scope.js';

// Built-in tool gating (M18) — deny-groups, the plan-mode preset, and the
// pre-dispatch strength/escape-surface probe
export type { ToolGroup, ToolGatingStrength, ToolGatingReport } from './tool-groups.js';
export { probeToolGating, ALL_TOOL_GROUPS, TOOL_GROUPS, PLAN_MODE_DENY_GROUPS } from './tool-groups.js';

// Subagent definition validation + the unified `subagent_completed.status` map
export { validateSubagents, mapSubagentStatus } from './subagents.js';

// Session-resume constraints (which inputs cannot change across resumed turns)
export type { ResumeFieldConstraint, ResumeConfigSnapshot } from './session-resume.js';
export {
  getSessionResumeConstraints,
  isSessionFieldMutable,
  findResumeViolations,
} from './session-resume.js';

// stdin guard (self-heals a throwing process.stdin under Passenger/CageFS;
// exported so hosts that touch stdin at boot can call it at process entry)
export type { StdinHost } from './stdin-guard.js';
export { ensureUsableStdin } from './stdin-guard.js';

// Disk skill discovery
export type {
  DiskSkill,
  ListDiskSkillsOptions,
  SkillSearchLocation,
  SkillScope,
  SkillLayout,
} from './skills-disk.js';
export { listDiskSkills, getSkillSearchDirs } from './skills-disk.js';
