<!-- anchor: k8fhrxmn -->
# @inharness-ai/agent-adapters

Unified TypeScript interface for AI agent SDKs. Run prompts through Claude Code, Codex, OpenCode, or Gemini with one consistent `AsyncIterable<UnifiedEvent>` stream.

```ts
import { createAdapter } from '@inharness-ai/agent-adapters';

const adapter = createAdapter('claude-code');

for await (const event of adapter.execute({
  prompt: 'Read package.json and summarize it.',
  systemPrompt: 'Be concise.',
  model: 'sonnet-4.6', // alias → 'claude-sonnet-4-6'
})) {
  if (event.type === 'text_delta') process.stdout.write(event.text);
  if (event.type === 'result') {
    // Two distinct metrics — see "Token usage" section below.
    console.log(`\n\nBilling: ${event.usage.inputTokens}in / ${event.usage.outputTokens}out`);
    // `contextSize` is undefined when the adapter has no window reading for the turn.
    console.log(`Context window used: ${event.contextSize ?? '(no reading)'} tokens`);
  }
}
```

<!-- anchor: iijtiowr -->
## Try it

Want to see all adapters in action? Spin up an interactive chat that lets you talk to each one in turn:

```bash
npx @inharness-ai/agent-chat basic
```

See [`@inharness-ai/agent-chat`](https://www.npmjs.com/package/@inharness-ai/agent-chat) for details.

<!-- anchor: obf5pmld -->
## Why

Every AI agent SDK has its own event protocol. Claude Code emits `SDKMessage`, Codex emits `ThreadEvent`, OpenCode uses SSE, Gemini has `AgentEvent`. This package normalizes all of them into a single typed stream — `AsyncIterable<UnifiedEvent>` — so your application code doesn't change when you swap agents.

**No existing package does this.** `coder/agentapi` wraps CLI processes (Go, no types). AG-UI is a wire protocol. Vercel AI SDK covers LLM APIs, not agent SDKs.

<!-- anchor: h5vvqppf -->
## Install

```bash
npm install @inharness-ai/agent-adapters

<!-- anchor: q4gzg5d2 -->
# Install only the SDKs you need (peer dependencies):
npm install @anthropic-ai/claude-agent-sdk   # for claude-code
npm install @openai/codex-sdk                 # for codex
npm install @opencode-ai/sdk                  # for opencode
npm install @google/gemini-cli-core           # for gemini

<!-- anchor: iivglsw9 -->
# For in-process MCP servers (optional):
npm install @modelcontextprotocol/sdk zod
```

<!-- anchor: eh1q9qhx -->
## Adapters

| Architecture | SDK | Streaming | Thinking | MCP | Session Resume | Subagents |
|---|---|---|---|---|---|---|
| `claude-code` | @anthropic-ai/claude-agent-sdk | Native deltas | Native streaming | Full (stdio, SSE, HTTP, in-process) | Yes (sessionId) | Native (Agent tool) — **definable** |
| `codex` | @openai/codex-sdk | Synthesized (full text) | Post-hoc summary | Pre-configured only | Yes (resumeThread) | No |
| `opencode` | @opencode-ai/sdk | Native SSE | Native (reasoning) | Stdio only | Yes (session.get) | Native (task tool) — observe only |
| `gemini` | @google/gemini-cli-core | Native | Native (thought) | Full (stdio, SSE, HTTP) | Yes (resumeChat) | Via threadId — observe only |

> **Subagents — observe vs. define.** Every adapter that surfaces subagent activity emits `subagent_started` / `subagent_progress` / `subagent_completed` events (see [Event Types](#event-types)). *Defining* subagents programmatically is a separate capability: pass `subagents: SubagentDefinition[]` on `execute()` and the model can invoke them via the native agent tool. Only `claude-code*` honors it today (mapped onto the SDK's `Options.agents`); the other adapters ignore the field and emit a one-shot `warning`. Check `architectureCapabilities(arch).subagentDefinition` before relying on it.
>
> ```ts
> await adapter.execute({
>   prompt: 'Use the code-explorer agent to map the auth flow.',
>   systemPrompt: 'You are a helpful assistant.',
>   model: 'sonnet-4.6',
>   subagents: [
>     {
>       name: 'code-explorer',
>       description: 'Read-only codebase explorer; use for locating code.',
>       prompt: 'You explore the codebase and report findings concisely.',
>       tools: ['Read', 'Grep', 'Glob'],
>       model: 'haiku',
>     },
>   ],
> });
> ```

<!-- anchor: szf9iagq -->
## Providers

Adapters can run against alternative API backends via **providers**. A provider knows how to configure each adapter for a given backend (env vars, base URLs, model names, etc.).

| Provider | Supported adapters | Backend |
|---|---|---|
| `minimax` | claude-code, opencode, codex | [MiniMax API](https://platform.minimax.io) (Anthropic + OpenAI compatible) |
| `ollama` | claude-code | Local [Ollama](https://ollama.com) inference |
| `openrouter` | opencode | [OpenRouter](https://openrouter.ai) multi-provider gateway |

```ts
import { createAdapter } from '@inharness-ai/agent-adapters';

// Convenience alias
const adapter = createAdapter('claude-code-minimax');

// Explicit provider config
const adapter = createAdapter('claude-code', {
  provider: 'minimax',
  apiKey: 'sk-...',
  region: 'global', // 'global' | 'cn'
});

// Same provider, different agent architecture
const opencode = createAdapter('opencode', { provider: 'minimax', apiKey: 'sk-...' });
const codex = createAdapter('codex', { provider: 'minimax', apiKey: 'sk-...' });

// Ollama (local inference)
const local = createAdapter('claude-code-ollama');
const local2 = createAdapter('claude-code', {
  provider: 'ollama',
  baseUrl: 'http://localhost:11434',
});
```

<!-- anchor: rc87w4e0 -->
### Architecture aliases

These convenience aliases create an adapter with a pre-configured provider:

| Alias | Equivalent |
|---|---|
| `claude-code-ollama` | `createAdapter('claude-code', { provider: 'ollama' })` |
| `claude-code-minimax` | `createAdapter('claude-code', { provider: 'minimax' })` |
| `opencode-openrouter` | `createAdapter('opencode', { provider: 'openrouter' })` |

<!-- anchor: nn2ydb1w -->
### Custom providers

Register your own provider for any API-compatible backend:

```ts
import { registerProvider } from '@inharness-ai/agent-adapters';
import type { ProviderPreset } from '@inharness-ai/agent-adapters';

registerProvider({
  name: 'openrouter',
  architectures: ['claude-code', 'opencode'],
  resolve(architecture, config) {
    switch (architecture) {
      case 'claude-code':
        return {
          custom_env: {
            ANTHROPIC_BASE_URL: 'https://openrouter.ai/api/v1',
            ANTHROPIC_AUTH_TOKEN: config.apiKey,
          },
        };
      case 'opencode':
        return {
          opencode_providerID: 'openrouter',
          opencode_apiKey: config.apiKey,
        };
      default:
        throw new Error(`Unsupported architecture: ${architecture}`);
    }
  },
});

const adapter = createAdapter('claude-code', { provider: 'openrouter', apiKey: '...' });
```

<!-- anchor: ogehxq8r -->
## Model aliases

Each architecture has a set of short aliases for popular models. Use an alias instead of the full model ID — the adapter resolves it at runtime. You can also pass the full model ID directly.

Models marked **adaptive-only** fix their own thinking budget: the adapter leaves them on native adaptive thinking and never pushes `claude_thinking: 'enabled'`.

| Architecture | Alias | Full model ID | |
|---|---|---|---|
| `claude-code` | `fable-5.1` | `claude-fable-5-1` | adaptive-only |
| | `opus-5.6` | `claude-opus-5-6` | adaptive-only |
| | `sonnet-5.6` | `claude-sonnet-5-6` | adaptive-only |
| | `opus-5.5` | `claude-opus-5-5` | adaptive-only; default effort `medium` |
| | `fable-5` | `claude-fable-5` | adaptive-only |
| | `sonnet-5` | `claude-sonnet-5` | adaptive-only |
| | `sonnet-4.6` | `claude-sonnet-4-6` | |
| | `sonnet-4.5` | `claude-sonnet-4-5-20250929` | |
| | `opus-5` | `claude-opus-5` | adaptive-only |
| | `opus-4.8` | `claude-opus-4-8` | adaptive-only |
| | `opus-4.7` | `claude-opus-4-7` | adaptive-only |
| | `opus-4.6` | `claude-opus-4-6` | adaptive-only |
| | `opus-4.5` | `claude-opus-4-5-20251101` | |
| | `haiku-4.5` | `claude-haiku-4-5-20251001` | |
| `claude-code-ollama` | `qwen-coder-32b` | `qwen2.5-coder:32b` | |
| | `deepseek-coder` | `deepseek-coder-v2:latest` | |
| | `codellama-70b` | `codellama:70b` | |
| | `llama-3.1-70b` | `llama3.1:70b` | |
| `claude-code-minimax` | `minimax-m2.7` | `MiniMax-M2.7` | |
| `codex` | `gpt-5.5` | `gpt-5.5` | |
| | `gpt-5.5-codex` | `gpt-5.5-codex` | |
| | `gpt-5.5-mini` | `gpt-5.5-mini` | |
| | `gpt-5.4` | `gpt-5.4` | |
| | `gpt-5.4-codex` | `gpt-5.4-codex` | |
| | `gpt-5.4-mini` | `gpt-5.4-mini` | |
| | `gpt-5` | `gpt-5` | |
| | `gpt-5-codex` | `gpt-5-codex` | |
| | `gpt-5-mini` | `gpt-5-mini` | |
| `opencode-openrouter` | `kimi-k2.6` | `moonshotai/kimi-k2.6` | |
| | `step-3.5-flash` | `stepfun/step-3.5-flash` | |
| | `ling-2.6-1t-free` | `inclusionai/ling-2.6-1t:free` | |
| | `minimax-m2.7` | `minimax/minimax-m2.7` | |
| | `claude-sonnet-5.6` | `anthropic/claude-sonnet-5.6` | |
| | `claude-sonnet-5` | `anthropic/claude-sonnet-5` | |
| | `claude-sonnet-4.6` | `anthropic/claude-sonnet-4.6` | |
| | `hy3-preview-free` | `tencent/hy3-preview:free` | |
| | `gemini-2.5-flash` | `google/gemini-2.5-flash` | |
| | `nemotron-3-super-free` | `nvidia/nemotron-3-super:free` | |
| | `claude-fable-5.1` | `anthropic/claude-fable-5.1` | |
| | `claude-fable-5` | `anthropic/claude-fable-5` | |
| | `claude-opus-5.6` | `anthropic/claude-opus-5.6` | |
| | `claude-opus-5.5` | `anthropic/claude-opus-5.5` | |
| | `claude-opus-5` | `anthropic/claude-opus-5` | |
| | `claude-opus-4.8` | `anthropic/claude-opus-4.8` | |
| | `claude-opus-4.7` | `anthropic/claude-opus-4.7` | |
| | `claude-sonnet-4` | `anthropic/claude-sonnet-4` | |
| | `claude-opus-4` | `anthropic/claude-opus-4` | |
| | `gemini-2.5-pro` | `google/gemini-2.5-pro` | |
| | `deepseek-r1` | `deepseek/deepseek-r1` | |
| `gemini` | `gemini-3.1-pro` | `gemini-3.1-pro-preview` | |
| | `gemini-3.1-flash` | `gemini-3-flash-preview` | |
| | `gemini-3.1-flash-lite` | `gemini-3.1-flash-lite-preview` | |
| | `gemini-2.5-pro` | `gemini-2.5-pro` | |
| | `gemini-2.5-flash` | `gemini-2.5-flash` | |
| | `gemini-2.5-flash-lite` | `gemini-2.5-flash-lite` | |
| | `gemini-2.0-flash` | `gemini-2.0-flash` | |

```ts
import { createAdapter, resolveModel, getModelsForArchitecture, MODEL_ALIASES } from '@inharness-ai/agent-adapters';

// Use aliases — resolved automatically by the adapter
const adapter = createAdapter('claude-code');
adapter.execute({ model: 'sonnet-4.7', ... });

// Full model ID also works (pass-through)
adapter.execute({ model: 'claude-sonnet-4-7-20250219', ... });

// Resolve manually
resolveModel('claude-code', 'opus-4.6');
// → 'claude-opus-4-6-20260401'

// List available models for an architecture
getModelsForArchitecture('claude-code');
// → [{ alias: 'sonnet-4.7', fullId: 'claude-sonnet-4-7-20250219' }, ...]

// Access the full catalog
MODEL_ALIASES['claude-code'];
// → { 'sonnet-4.7': 'claude-sonnet-4-7-20250219', ... }
```

Unknown aliases throw an `AdapterError` with the list of available aliases for that architecture. TypeScript also provides compile-time autocomplete for known aliases when the architecture generic is specified.

<!-- anchor: qorczfyw -->
## UnifiedEvent

All adapters produce the same event types:

| Event | Description |
|---|---|
| `adapter_ready` | SDK-native config snapshot emitted once at startup (secrets redacted by key name, value prefix and origin — see below) |
| `text_delta` | Incremental text output |
| `thinking` | Model reasoning/thinking |
| `tool_use` | Tool invocation started |
| `tool_result` | Tool invocation completed |
| `assistant_message` | Full normalized message |
| `subagent_started` | Subagent lifecycle cycle began. `resumed: true` when the model re-entered a helper it already spawned (claude-code `SendMessage`) — same `taskId`, new `toolUseId`. Only agents *this run* spawned: teammates and cross-session peers emit nothing |
| `subagent_progress` | Subagent progress update |
| `subagent_completed` | Subagent cycle finished — one per `subagent_started`, so a re-entered agent closes more than once; its terminator is the **last** completion for its `taskId` |
| `result` | Terminal event — output, rawMessages, usage (BILLING tokens), contextSize (CONTEXT WINDOW utilization). Optional `localCommand` (today only `'compact'`) marks a turn that ran a local command with no model generation — read its presence, not its value; such a `result` is not a context-window reading (`localCommand` added in 0.22.0) |
| `user_message` | A message pushed into the live session mid-turn (streaming-input mode — see [Mid-turn message injection](#mid-turn-message-injection)) |
| `error` | Error event |
| `warning` | Non-fatal notice (e.g. an option was dropped by this adapter) |
| `compact_started` | A context compaction is running. No payload. Optional — a `compact` may arrive without it. At most one per compaction: the compaction stays open until its `compact`, its `compact_failed`, the turn's `result`, a terminal `error` or the end of the stream; a later compaction gets its own. Never terminal. Added in 0.22.0 |
| `compact` | A compaction finished: `trigger` (`'manual'` for every `/compact`, `'auto'` for the engine's own), `preTokens`, and when known `postTokens`, `durationMs`, `summary`. `postTokens` is not the context size after compaction (it excludes system prompt and tools). A turn may carry several. Added in 0.22.0 |
| `compact_failed` | A compaction failed: optional `error`. Arrives before the turn's `result`, at most once per failed compaction, and is never an `error` event. Added in 0.22.0 |

The compaction events are ordinary ordered events and are not a capability: an adapter whose engine does not report compaction emits none of them and no `warning`. Today only claude-code emits them, for the main session only; codex, opencode and gemini emit none. Removed in 0.22.0: the `flush` event (and the `StreamObserver.onFlush` method) — there is no compaction boundary hint any more, use the compaction events above. `warning` is the only side-band event — "`result` is terminal" means the last non-`warning` event.

<!-- anchor: m9otdye2 -->
### adapter_ready — startup audit trail

Every `execute()` emits exactly one `adapter_ready` event right after the adapter finishes building its SDK-native config, and before the first SDK call. It lets consumers see what the underlying library actually received — useful when options differ per adapter (e.g. Codex hardcodes `approvalPolicy='never'`, OpenCode drops `planMode`, Gemini maps `planMode → approvalMode:'plan'`).

```ts
for await (const event of adapter.execute(params)) {
  if (event.type === 'adapter_ready') {
    console.log(`${event.adapter} is using:`, event.sdkConfig);
  }
}
```

- `event.adapter` — the runtime adapter name (`'claude-code' | 'codex' | 'gemini' | 'opencode'`).
- `event.sdkConfig` — the **adapter-specific** config object passed to the underlying SDK (not unified). Shape:
  - claude-code: `{ options }` — the `Options` passed to `query()`.
  - codex: `{ codexOptions, threadOptions, resumeSessionId? }` — constructor + thread options.
  - opencode: `{ port, config }` — the `createOpencode()` input.
  - gemini: the `ConfigParameters` passed to `new Config(...)`.

**Secret redaction.** Field names matching `/apikey|api_key|token|secret|password|authorization|credential|bearer/i` have their string values replaced with `'[REDACTED]'`. Redaction is recursive through nested objects and arrays, so MCP `env` entries like `GITHUB_TOKEN` and `headers: { Authorization: 'Bearer ...' }` are also scrubbed. The payload is therefore safe to log at info level. A secret stashed under a non-matching custom field name is still caught when its value starts with a known credential prefix (`sk-`, `xoxb-`, `ghp_`, `AKIA…`, `AIza…`).

**Redaction by origin (added in 0.22.0).** On top of that, every adapter redacts its `sdkConfig` by where each value came from: every value inherited from the host environment (`process.env`), every `custom_env` value, and every MCP server's `env` and `headers` value is replaced with `'[REDACTED]'`, whatever its key or value prefix. The keys stay visible, so you can still audit which variables were set. Only values the adapter sets itself stay in clear — constants and values derived from typed options — and only when `custom_env` does not override them. Redaction works on a copy: the options handed to the SDK are unchanged. Per adapter:

- **claude-code:** host-environment values in `options.env`, `custom_env`, and MCP `env` / `headers` are redacted. In clear: `CLAUDE_CODE_DISABLE_CRON` (always), `CLAUDE_CODE_ENABLE_TODO_TOOLS` (constants) and `ANTHROPIC_BASE_URL` (from `ollama_baseUrl`); an adapter value that `custom_env` overrides is the consumer's and is redacted.
- **codex:** `codexOptions.apiKey` inherited from the host `OPENAI_API_KEY` (no `codex_apiKey` configured) is redacted whatever its prefix. codex carries no `custom_env` values and no MCP `env` / `headers` (`mcpServers` is ignored with a warning).
- **opencode:** every `config.mcp.<server>.env` value, and the provider key inherited from the host `OPENROUTER_API_KEY` (`config.provider.<providerID>.api`, no `opencode_apiKey` configured), are redacted whatever their prefix.
- **gemini:** the `env` of stdio MCP servers and the `headers` of SSE/HTTP MCP servers in `mcpServers` are redacted.

If the adapter had to drop or override options (e.g. Codex emits a `warning` when `mcpServers` is provided), those `warning` events fire *before* `adapter_ready`, so the ordering reads as: "here is what I threw away → here is what I kept".

Options an adapter **pins** — ones you cannot set — are visible here too, so a posture you did not choose is at least one you can see. The standing case: claude-code pins `settings.crossSessionInbound: 'refuse'` on every run, so an inbound turn from another local Claude session never reaches the model. It also confines outbound `SendMessage` to subagents the run itself spawned. Agent teams and cross-session peer messaging are not supported.

<!-- anchor: 05ijf13u -->
## MCP servers

The library supports four MCP server transport types, matching the Model Context Protocol spec:

| Type | Config | Supported adapters |
|---|---|---|
| **Stdio** | `{ command, args, env }` | claude-code, opencode, gemini |
| **SSE** | `{ type: 'sse', url, headers }` | claude-code, gemini |
| **HTTP** | `{ type: 'http', url, headers }` | claude-code, gemini |
| **In-process (SDK)** | `{ type: 'sdk', name, instance }` | claude-code |

<!-- anchor: f0msjzy9 -->
### Stdio MCP servers

External MCP servers that run as subprocesses — works across most adapters:

```ts
const adapter = createAdapter('claude-code');

for await (const event of adapter.execute({
  prompt: 'List files in /tmp using the filesystem server.',
  systemPrompt: 'Be concise.',
  model: 'sonnet-4.5',
  mcpServers: {
    filesystem: {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
    },
  },
})) {
  // handle events...
}
```

<!-- anchor: 4z6hz5dh -->
### In-process MCP servers

Create custom MCP tools that run in the same process — no subprocess spawning, direct access to your application state:

```ts
import { z } from 'zod';
import { createAdapter, createMcpServer, mcpTool } from '@inharness-ai/agent-adapters';

// Define tools with Zod schemas
const tools = [
  mcpTool('get_user', 'Look up a user by ID', { userId: z.string() }, async (args) => {
    const user = await db.users.find(args.userId);
    return { content: [{ type: 'text', text: JSON.stringify(user) }] };
  }),

  mcpTool('list_orders', 'List recent orders', { limit: z.number().default(10) }, async (args) => {
    const orders = await db.orders.recent(args.limit);
    return { content: [{ type: 'text', text: JSON.stringify(orders) }] };
  }),
];

// Create server — returns a config for RuntimeExecuteParams
const { config } = createMcpServer({ name: 'my-app', tools });

const adapter = createAdapter('claude-code');

for await (const event of adapter.execute({
  prompt: 'Look up user U123 and list their recent orders.',
  systemPrompt: 'Use the available tools.',
  model: 'sonnet-4.5',
  mcpServers: { 'my-app': config },
})) {
  // handle events...
}
```

`createMcpServer` requires `@modelcontextprotocol/sdk` and `zod` as peer dependencies. Input schemas must be Zod raw shapes (e.g. `{ name: z.string() }`).

<!-- anchor: z0tewkbk -->
### Mixing server types

You can combine different server types in a single execution:

```ts
import { createMcpServer, mcpTool } from '@inharness-ai/agent-adapters';

const { config: appTools } = createMcpServer({
  name: 'app',
  tools: [/* your in-process tools */],
});

adapter.execute({
  prompt: '...',
  systemPrompt: '...',
  model: 'sonnet-4.5',
  mcpServers: {
    app: appTools,                                           // in-process
    filesystem: { command: 'npx', args: ['...'] },           // stdio
    remote: { type: 'sse', url: 'https://mcp.example.com' }, // SSE
  },
});
```

<!-- anchor: lu6qg8rz -->
### MCP per adapter

| Adapter | Behavior |
|---|---|
| **claude-code** | Full support — all 4 transport types. SDK handles connections natively. The key `workspace` is reserved by the CLI: a server under it is skipped with a warning. Under soft path-scope every supplied server stays callable (its file reach is not bounded by the scope): path-scope hides only built-in groups (`shell`, `skills`, `orchestration`, `product-files`), never a consumer MCP tool. |
| **gemini** | Stdio, SSE, HTTP — mapped to gemini-cli-core's `MCPServerConfig`. In-process (SDK) servers are skipped. Path-scope hides only the built-in `shell` and `skills` (`activate_skill`) groups (and withholds `save_memory`), never a supplied server. |
| **opencode** | Stdio only — other types are silently skipped. |
| **codex** | No dynamic MCP configuration. The SDK does not expose MCP setup. Pre-configure servers via `codex mcp add` CLI or `~/.codex/config.toml`. A warning is logged if `mcpServers` is provided. |

<!-- anchor: qmp0wgdf -->
### McpServerConfig types

```ts
import type {
  McpServerConfig,        // union of all 4 types
  McpStdioServerConfig,   // { command, args?, env? }
  McpSseServerConfig,     // { type: 'sse', url, headers? }
  McpHttpServerConfig,    // { type: 'http', url, headers? }
  McpSdkServerConfig,     // { type: 'sdk', name, instance }
} from '@inharness-ai/agent-adapters';
```

<!-- anchor: yy933loh -->
## Inline skills

Pass skill definitions directly via `RuntimeExecuteParams.skills` instead of writing files into `.claude/skills/` ahead of time. Each skill is a `{ name, description, content }` triple — content is the Markdown body the model would normally read from a `SKILL.md` file. The library materializes them to a per-call tmpdir, wires the running SDK to load them, and removes everything in `finally` (abort-safe — works through SDK errors, timeouts, and `AbortController.abort()`).

```ts
import { createAdapter } from '@inharness-ai/agent-adapters';

const adapter = createAdapter('claude-code');

for await (const event of adapter.execute({
  prompt: 'Use the rhyme skill on "potato".',
  systemPrompt: 'Be playful.',
  model: 'sonnet-4.5',
  skills: [
    {
      name: 'rhyme',
      description: 'Generate three rhymes for a given word.',
      content: '# Rhyme\n\nReturn three words that rhyme with the input, one per line.\n',
    },
  ],
})) {
  // handle events...
}
```

<!-- anchor: 1u8g4t8m -->
### How each adapter receives the skill

| Adapter | Mechanism | Pollutes user cwd? |
|---|---|---|
| **claude-code** | tmpdir registered as a `local` plugin via `Options.plugins` | No |
| **gemini** | passed inline via `Config.skills: SkillDefinition[]` (`body` is the content) | No |
| **opencode** | mirrored into `<cwd>/.opencode/skills/agent-adapters-<uuid>-<slug>/SKILL.md` | Yes — uuid-prefixed, removed in `finally` |
| **codex** | mirrored into `<cwd>/.agents/skills/agent-adapters-<uuid>-<slug>/SKILL.md` | Yes — uuid-prefixed, removed in `finally` |

OpenCode and Codex SDKs have no programmatic skills API, so the library mirrors the SKILL.md files into the directories those agents auto-scan. The `agent-adapters-<uuid>-` prefix guarantees no collision with skills the user already keeps under those paths, and cleanup removes only the directories this call created.

<!-- anchor: gmkfocfk -->
### InlineSkill type

```ts
import type { InlineSkill } from '@inharness-ai/agent-adapters';

interface InlineSkill {
  name: string;                // kebab-case identifier, must be unique within the call
  description: string;         // one-line summary shown to the model in the skill listing
  content: string;             // Markdown body without frontmatter — the helper prepends it
  files?: Record<string, string>; // extra files placed alongside SKILL.md (POSIX-style relative paths)
  metadata?: Record<string, string | number | boolean>; // optional extra frontmatter keys
}
```

Validation: names with `/`, `\`, or `..` are rejected (path traversal); slugs longer than 64 chars or that collide within the same call throw. `files` keys must be relative (no leading `/`, no absolute paths), must not contain `..` segments, must not equal `SKILL.md` (use `content` for the main body), and are capped at 200 chars.

<!-- anchor: l27wqkzc -->
### Multi-file skills

Real Claude Code skills are often directories — a main `SKILL.md` plus helper files the model can `Read`/`Glob`. Pass them via `files`:

```ts
{
  name: 'codereview',
  description: 'Reviews a TypeScript file against project conventions.',
  content: '# Code review\n\nWhen invoked, read CHECKLIST.md and apply each item to the target file.\n',
  files: {
    'CHECKLIST.md': '- [ ] Imports sorted\n- [ ] No `any` types\n- [ ] ...\n',
    'examples/good.ts': '// idiomatic example\n',
    'examples/bad.ts':  '// anti-pattern\n',
  },
}
```

Materialized layout:
```
<tmpRoot>/skills/codereview/
  SKILL.md         ← built from `content`
  CHECKLIST.md     ← from files
  examples/
    good.ts
    bad.ts
```

For codex/opencode the entire tree is mirrored under `<cwd>/<subdir>/agent-adapters-<uuid>-codereview/`. **Gemini exception:** its `SkillDefinition.body` API takes a single string, so extra `files` are written to disk for parity but the model only sees `content`. The gemini adapter emits a `console.warn` when `files` is non-empty.

<!-- anchor: 9p6er8yi -->
### Listing disk skills

`InlineSkill` is the write side. For the read side — discovering the skills a runtime **already auto-loads from disk** (the directories it scans whether you want it to or not) — use `listDiskSkills(architecture)`. It scans the same project/global/system directories the runtime reads and returns one entry per `<name>/SKILL.md`, parsed for frontmatter `name`/`description` (block scalars folded) plus any extra flat metadata keys.

```ts
import { listDiskSkills, getSkillSearchDirs } from '@inharness-ai/agent-adapters';

const skills = await listDiskSkills('claude-code', { cwd: process.cwd() });
for (const s of skills) {
  console.log(s.scope, s.source, s.name, '—', s.description);
}

// Inspect which directories would be scanned, without touching disk:
getSkillSearchDirs('opencode'); // [{ dir, scope, source, layout }, ...]
```

Directories scanned per architecture:

| Architecture | Project (relative to `cwd`) | Global (relative to `home`) | System |
|---|---|---|---|
| `claude-code` | `.claude/skills` | `~/.claude/skills` | — |
| `codex` | `.agents/skills` | `~/.agents/skills` | `/etc/codex/skills` |
| `opencode` | `.opencode/skills`, `.claude/skills`, `.agents/skills` | `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills` | — |
| `gemini` | `.gemini/extensions/<ext>/skills` | `~/.gemini/extensions/<ext>/skills` | — |

Results are **not** deduplicated: the same skill name in both a project and a global directory yields two entries, each with its own `scope` (`project`/`global`/`system`) and `source` so you can see where each came from. `cwd` defaults to `process.cwd()` and `home` to `os.homedir()`. Gemini skills live only inside extensions, so a repo without extensions returns `[]`. Missing directories and unknown architectures return `[]`.

<!-- anchor: stbvlncx -->
## Error handling

All adapters emit typed errors via the `error` event. The error hierarchy lets you distinguish failure causes:

```ts
import {
  AdapterError,        // base class — all adapter errors extend this
  AdapterInitError,    // SDK initialization failed (missing API key, SDK not installed)
  AdapterTimeoutError,     // timeoutMs exceeded — the absolute backstop
  AdapterIdleTimeoutError, // idleTimeoutMs exceeded — the run stalled with nothing outstanding
  AdapterToolCallTimeoutError, // toolCallTimeoutMs exceeded — one tool call stood still
  AdapterSubagentTimeoutError, // subagentTimeoutMs exceeded — one subagent stopped reporting
  AdapterAbortError,       // adapter.abort() was called manually
} from '@inharness-ai/agent-adapters';

for await (const event of adapter.execute(params)) {
  if (event.type === 'error') {
    if (event.error instanceof AdapterTimeoutError) {
      console.log('Timed out — retrying with longer timeout');
    } else if (event.error instanceof AdapterIdleTimeoutError) {
      console.log('Engine stalled — go find what hung');
    } else if (event.error instanceof AdapterToolCallTimeoutError) {
      console.log(`Tool ${event.error.toolName} (${event.error.toolUseId}) hung — check the tool/server`);
    } else if (event.error instanceof AdapterAbortError) {
      console.log('Aborted by user');
    } else {
      console.error('Adapter error:', event.error);
    }
  }
}
```

Four adapter-side clocks bound a run, all optional — omitting any of them is a guarantee that no timer is armed, not a request for a default:

- **`timeoutMs` — the absolute backstop.** It bounds the whole `execute()` call, measured from run start, and is armed exactly once: no event, tool result or `pushMessage()` re-arms it. On expiry the adapter emits `AdapterTimeoutError` and stops. **Omitting it means no wall-clock bound at all** — there is no fallback default.
- **`idleTimeoutMs` — the idle clock.** It advances only while *nothing is outstanding* and stops (without resetting — the budget is cumulative) while work is in flight. Outstanding work is a `tool_use` still waiting for its `tool_result`, an open subagent, an unsettled background task, an unanswered `user_input_request`, or a `streamingInput` channel open and waiting for your next push. So a slow tool, a long subagent or a human taking their time never trips it; an engine that went quiet while still owing you something does, with `AdapterIdleTimeoutError`. It is not a "time since last event" timer. Under `streamingInput: true` only `timeoutMs` runs between pushes — a push buys no fresh budget. It never counts your own time: the clock is stopped while your loop body is still handling an event, and it stops for good once the run has delivered its final `result`, so a slow consumer or a slow engine shutdown can't turn a finished run into an idle expiry.

- **`toolCallTimeoutMs` — one tool call.** Armed at each `tool_use`, disarmed by its `tool_result`, per call (sequential calls each get the full value). Expiry ends the **whole run** with `AdapterToolCallTimeoutError` naming the call — no adapter can hand the model a result for an abandoned call. A call that opens a subagent is exempt (the subagent cap bounds it), and so is a call with an unanswered `user_input_request` under it: a human is slow, not the call. A request names no call, so every call in flight is suspended while any request is unanswered, and each gets the full value again once none is left. A turn's `result` does not disarm a call — only its own `tool_result` does.
- **`subagentTimeoutMs` — one open subagent.** Armed when a subagent opens and re-armed only by that subagent's own `subagent_started` (re-entry included) and `subagent_progress`. Expiry closes it with the synthesized `subagent_completed { status: 'aborted' }` and ends the run with `AdapterSubagentTimeoutError`. On opencode and gemini the subagent lifecycle is synthesized, so the cap is worth what that synthesis is worth.

An unanswered `user_input_request` is the one kind of outstanding work with no cap of its own: only `timeoutMs` and `abort()` end a run parked on a human.

When `adapter.abort()` is called manually, it emits an `AdapterAbortError` event and stops.

<!-- anchor: whjvx5rk -->
## Tree-shakeable imports

Import only the adapter you need — no unnecessary SDK dependencies:

```ts
import { ClaudeCodeAdapter } from '@inharness-ai/agent-adapters/claude-code';
import { CodexAdapter } from '@inharness-ai/agent-adapters/codex';
import { OpencodeAdapter } from '@inharness-ai/agent-adapters/opencode';
import { GeminiAdapter } from '@inharness-ai/agent-adapters/gemini';
```

<!-- anchor: t74z1v32 -->
## Observer pattern

Attach observers to the event stream without consuming it. For quick debugging, use the built-in `createConsoleObserver`:

```ts
import { createAdapter, observeStream, createConsoleObserver } from '@inharness-ai/agent-adapters';

const adapter = createAdapter('claude-code');
const stream = adapter.execute(params);

for await (const _ of observeStream(stream, [createConsoleObserver()])) {
  // text deltas, tool calls, tool results, subagent lifecycle and usage
  // are printed to process.stdout as they arrive
}
```

Options: `{ color?, thinking?, subagents?, usage?, toolResultMaxLen?, stream?, showAdapterReady?, compactAdapterReady?, sdkConfigInclude?, sdkConfigExclude? }` — all optional; `color` auto-detects TTY, `stream` accepts any `NodeJS.WritableStream` (useful for tests). `showAdapterReady` (default `true`) prints the SDK-native config snapshot at the start of each run; `compactAdapterReady` (default `false`) switches it from pretty-printed JSON to a single line.

`sdkConfigInclude` / `sdkConfigExclude` filter which paths in the `adapter_ready.sdkConfig` payload are printed. Matched subtrees are replaced with the string `"[Excluded]"` — the key stays in place so you can still see which fields the adapter passed to the SDK. Paths use dot notation with `*` as a single-segment wildcard (e.g. `'mcpServers.*.instance'`). If both are set, exclusion wins.

```ts
// Hide large/noisy fields but still see their keys in the tree
createConsoleObserver({
  sdkConfigExclude: ['mcpServers.*.instance', 'systemPrompt'],
});

// Or invert: show only what you care about
createConsoleObserver({
  sdkConfigInclude: ['model', 'maxTurns', 'mcpServers.*.command'],
});
```

For custom behavior, implement `StreamObserver` yourself:

```ts
import type { StreamObserver } from '@inharness-ai/agent-adapters';

const logger: StreamObserver = {
  onTextDelta(text) { process.stdout.write(text); },
  onToolUse(name, id) { console.log(`\nTool: ${name}`); },
  onResult(output, msgs, usage) { console.log(`\nTokens: ${usage.inputTokens}+${usage.outputTokens}`); },
};

for await (const event of observeStream(stream, [logger])) {
  // events are dispatched to observers AND available here
}
```

<!-- anchor: vlyshel0 -->
## Streaming utilities

```ts
import { collectEvents, filterByType, takeUntilResult, splitBySubagent, extractText } from '@inharness-ai/agent-adapters';

// Collect all events into array — drains until the stream ends; there is NO default bound
const events = await collectEvents(stream);
// Pass one if you want it (rejects on expiry). On claude-code, size
// claude_backgroundHoldCapMs under it, or the typed hold-cap error never surfaces.
const bounded = await collectEvents(stream, 120_000);

// Filter to specific event type
for await (const delta of filterByType(stream, 'text_delta')) {
  process.stdout.write(delta.text);
}

// Stop after result/error
for await (const event of takeUntilResult(stream)) { ... }

// Separate main and subagent events (a re-entered subagent's cycles all land in
// `subagent`, in stream order — group by `taskId` and treat the LAST
// `subagent_completed` for an id as that agent's end)
const { main, subagent } = await splitBySubagent(stream);

// Get just the text output
const text = await extractText(stream);
```

<!-- anchor: shzuzrl3 -->
## Session resume

Pass `resumeSessionId` (from a prior `result.sessionId`) to continue a conversation. One invariant holds across every adapter:

> **`model` and the reasoning/thinking configuration must stay constant for the lifetime of a session.**

Adapters are stateless — they keep no record of how a session was originally configured, so they cannot enforce this at runtime. The underlying providers do, though. On claude-code it fails hard: the prior assistant turn's `thinking` blocks are immutable, so resuming with a different thinking/effort/model config makes Anthropic reject the turn with

```
400 ... `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified.
```

Other adapters are more forgiving, but switching model or reasoning mid-thread is still wrong there. **To change the model or thinking config, start a new session — don't resume.**

The library exposes this declaratively so your UI can lock the right controls (or decide to fork a new thread). The `ArchOption` schema marks immutable fields with `resumeImmutable: true`, and three pure, stateless helpers expose it:

```ts
import { getSessionResumeConstraints, findResumeViolations, isSessionFieldMutable } from '@inharness-ai/agent-adapters';

// Which fields to disable in the UI once a thread is active:
getSessionResumeConstraints('claude-code');
// [ { path: 'model', reason: '...' },
//   { path: 'architectureConfig.claude_thinking', reason: '...' },
//   { path: 'architectureConfig.claude_thinking_budget', reason: '...' },
//   { path: 'architectureConfig.claude_effort', reason: '...' } ]

isSessionFieldMutable('claude-code', 'architectureConfig.claude_effort'); // false
isSessionFieldMutable('gemini', 'architectureConfig.gemini_temperature'); // true (generation-only)

// Before resuming, diff the thread's original config against the new one (you hold both):
const violations = findResumeViolations(
  'claude-code',
  thread.originalConfig,            // { model, architectureConfig } stored at turn 1
  { model, architectureConfig },    // current UI state
);
if (violations.length > 0) {
  // changing an immutable field — start a NEW session instead of resuming
}
```

`findResumeViolations` only flags a field when it is present on **both** sides and the values differ — partial configs never produce false positives. Per-turn fields (prompt, system prompt, tools, MCP servers, skills, plan mode, temperature/top-p) are all mutable and never reported.

<!-- anchor: q2v7de4o -->
## Image input

Attach images to the prompt with `images` — one unified shape, delivered to each
runtime in its native form. A source is inline `base64`, a remote `url`, or a
local `file` path; the `base64`/`url` members are byte-identical to the image
`source` you receive on output, so the vocabulary is the same on both sides.

```ts
import { createAdapter } from '@inharness-ai/agent-adapters';

const adapter = createAdapter('claude-code');

for await (const event of adapter.execute({
  prompt: 'What is in this image?',
  systemPrompt: 'Be concise.',
  model: 'sonnet-4.6',
  images: [
    { type: 'base64', mediaType: 'image/png', data: pngBase64 },
    { type: 'url', url: 'https://example.com/diagram.png' },
    { type: 'file', path: '/abs/path/screenshot.png' }, // mediaType inferred from extension
  ],
})) {
  // …
}
```

All four adapters accept images — `architectureCapabilities(arch).imageInput` is
`true` for every built-in architecture. The adapter bridges whatever its SDK
lacks, transparently:

- **claude-code** — `base64`/`url` go to the SDK natively; a `file` is read and
  inlined. `base64` `mediaType` must be `image/jpeg`, `image/png`, `image/gif`,
  or `image/webp` (Anthropic's accepted set) or the call errors.
- **gemini** — delivered as a `media` content part (`base64`/`file` inline,
  `url` as a uri).
- **codex** — the SDK takes only a local image path, so `base64` is written to a
  temp file and `url` is downloaded to one (both removed when the call ends);
  `file` passes through.
- **opencode** — delivered as a `file` part; `base64` is written to a temp file
  referenced as `file://…`, `url` passes through.

Images ride with the initial `prompt` and, on `claude-code`, mid-turn via
`pushMessage(text, images)` (see [Mid-turn message injection](#mid-turn-message-injection)).
Omitting `images` — or passing `[]` — is identical to a text-only prompt.

<!-- anchor: mmfqedyu -->
## Mid-turn message injection

By default `execute()` is one-shot: one prompt in, one `result` out. Opt into **streaming-input mode** with `streamingInput: true` to keep the session's input channel open and push additional user messages *while the agent is still working* — useful for chat UIs that want to leave the composer unlocked during a turn.

```ts
import { createAdapter, architectureCapabilities } from '@inharness-ai/agent-adapters';

// Discover support up front — no trial call needed.
if (!architectureCapabilities('claude-code').midTurnPush) return; // → true for claude-code

const adapter = createAdapter('claude-code');

for await (const event of adapter.execute({
  prompt: 'Start the long task…',
  systemPrompt: '…',
  model: 'sonnet-4.6',
  streamingInput: true, // open input channel, seeded with `prompt`
})) {
  if (event.type === 'tool_use') {
    // Inject a follow-up into the LIVE session.
    const accepted = adapter.pushMessage?.('Also handle the edge case.') ?? false;
    // accepted === false → the turn is closing; re-dispatch after it ends
    // with a fresh execute({ resumeSessionId }) instead.
  }
  if (event.type === 'user_message') {
    // The push was accepted — persist it as a user message in your transcript.
    // Emitted before the model's response, so rendered order matches the model's view.
  }
  if (event.type === 'result') {
    // In streaming-input mode you may receive MULTIPLE result events — one per
    // delivered turn. A push accepted during a turn runs as the next turn in the
    // same session and yields its own result.
  }
}
```

Contract:

- **`pushMessage(text, images?): boolean`** — `true` if the message was accepted onto the open channel, `false` if the channel is closed/closing (turn ended) or the adapter isn't in streaming-input mode. The boolean tells you which delivery path the message took — there is **no lost-message window**: on `false`, re-dispatch after the turn via `resumeSessionId`. Optional `images` (same shape as `RuntimeExecuteParams.images`) are normalized exactly like the initial prompt's; an unsupported media type or unreadable file **throws synchronously** (distinct from the `false` return, which only means the channel was closed).
- **`user_message` event** — emitted the moment a push is accepted, before the model responds to it; carries `images` when the push included any.
- **Multiple `result` events** — `execute()` stays alive across turns until the channel drains (no pending push after a `result`) or you call `abort()`. With `streamingInput` off, behavior is unchanged: a single `result`, then the stream ends.
- **Capability** — only `claude-code` (and its provider variants) supports this today; `architectureCapabilities(arch).midTurnPush` is `false` for `codex`, `gemini`, `opencode`, and unknown architectures. For those, use the after-turn path (re-dispatch with `resumeSessionId`).

> **Mid-turn ≠ instantaneous.** The contract is "delivered as early as the runtime allows." Whether the underlying SDK hands a pushed message to the model *between tool calls* within a turn or only at the *next turn boundary* is a property of the runtime. For `claude-code` (riding `@anthropic-ai/claude-agent-sdk`'s streaming-input mode) the observed behavior is **true mid-turn delivery**: a message pushed after the model's first tool call is acted on within the *same* turn (the model issues a follow-up tool call before the single `result`) — see the streaming-input E2E in `src/testing/e2e/claude-code.e2e.test.ts`. A push that lands exactly at the turn boundary instead runs as the next turn in the same session and yields an additional `result`.

<!-- anchor: dv0f1to5 -->
## Token usage

Every `result` event carries **two distinct metrics** — pick the right one for your UI:

| Metric                 | Field on `result`                       | Bounded by              | Use for                                          |
|------------------------|-----------------------------------------|-------------------------|--------------------------------------------------|
| **USAGE BILLING TOKENS**  | `result.usage` (per turn)             | unbounded across turns  | cost, billing alarms, USD estimation             |
| **USAGE CONTEXT WINDOW**  | `result.contextSize`                  | model's context window  | "tokens left", IDE-style `12.6k / 200k` bars     |

Both are emitted by every adapter (claude-code, codex, gemini, opencode) on every `result`. They mean different things: billing totals can grow without bound across resumed turns (replayed history is re-billed, often at a cache-discounted rate), while context-window utilization is capped by the model and can never exceed it.

<!-- anchor: 1fxt5p78 -->
### USAGE CONTEXT WINDOW — show "X / 200k" utilization

Take the `contextSize` of the LAST `result` WITHOUT `localCommand` and divide by the model's window. `getModelContextWindow(architecture, model)` returns the cap. A `result` carrying `localCommand` (of any value, e.g. a `/compact` turn) reports `contextSize: 0`, which is not a reading, so it leaves the run's `contextSize` unchanged. `contextSize` is optional: when the last `result` without `localCommand` has it `undefined`, the run has no window reading — it is not `0`.

```ts
import { createAdapter, getModelContextWindow } from '@inharness-ai/agent-adapters';

const architecture = 'claude-code';
const model = 'sonnet-4.6';
const adapter = createAdapter(architecture);

let lastContextSize: number | undefined;
for await (const event of adapter.execute({
  prompt: 'Summarize today\'s standup.',
  systemPrompt: 'Be concise.',
  model,
})) {
  if (event.type === 'result' && !event.localCommand) lastContextSize = event.contextSize;
}

const cap = getModelContextWindow(architecture, model) ?? 200_000;
if (lastContextSize === undefined) {
  console.log('Context: no window reading for this run');
} else {
  const pct = ((lastContextSize / cap) * 100).toFixed(1);
  console.log(`Context: ${lastContextSize.toLocaleString()} / ${cap.toLocaleString()} (${pct}%)`);
  // → Context: 12,624 / 200,000 (6.3%)
}
```

`contextSize` is the window after THIS turn, never a sum — do NOT add it up across turns or across model calls. The run's value is the `contextSize` of the last `result` without `localCommand`. How each adapter counts it:

- **claude-code (changed in 0.22.0):** the prompt plus the final output of the turn's **last main-session model call** (`parent_tool_use_id == null`; subagent calls never set it): the input side from that call's `assistant` frame, the output side from that call's last `message_delta`. Since `result.usage` is the sum over the turn's calls, `contextSize` is no longer `usage.inputTokens + usage.outputTokens` when a turn made several calls. After a mid-turn auto-compaction the last call is one made after it, so `contextSize` shows the window as compacted at the end of the turn. When either frame of that call is missing, or the turn has no main-session call after its last compaction, there is no reading and `contextSize` is `undefined` — never `0` and never the turn sum `usage.inputTokens + usage.outputTokens`.
- **codex, opencode, gemini:** still computed from the turn's usage, `usage.inputTokens + usage.outputTokens`.

A call's `inputTokens` already includes the full conversation up to that call (the model is re-fed the history, cache included); adding `outputTokens` gives the conversation size after it. A `localCommand` result has `contextSize` `0` — the only zero, never a reading, because a model call always has a non-empty prompt. The `contextSize(usage)` helper is just `usage.inputTokens + usage.outputTokens` over whatever usage you pass; it is **not** the same as `result.contextSize` on claude-code — read `result.contextSize` directly.

<!-- anchor: e6drht70 -->
### USAGE BILLING TOKENS — sum across turns for session totals

`result.usage` is the cost of THIS turn only, never a running total. On claude-code it is the SDK's per-turn sum over the turn's model calls (billing), with the cache buckets inside `inputTokens`; a `localCommand` result reports all-zero usage and adds nothing. On a resumed session (`resumeSessionId`), the new turn's `usage` does NOT include prior turns. To show a running session-level total, sum across calls:

```ts
import { addUsage, sumUsage, sumUsageFromEvents } from '@inharness-ai/agent-adapters';

const turn1 = await collectEvents(adapter.execute({ prompt: '...' }));
const r1 = turn1.find((e) => e.type === 'result')!;

const turn2 = await collectEvents(adapter.execute({
  prompt: '...',
  resumeSessionId: r1.sessionId,
}));
const r2 = turn2.find((e) => e.type === 'result')!;

const total = sumUsage(r1.usage, r2.usage);
console.log(`session billing: ${total.inputTokens} in / ${total.outputTokens} out`);

// Equivalent if you keep the raw event lists:
const total2 = addUsage(sumUsageFromEvents(turn1), sumUsageFromEvents(turn2));
```

This pattern matches the [Anthropic Agent SDK cost-tracking docs](https://code.claude.com/docs/en/agent-sdk/cost-tracking): *"each result only reflects the cost of that individual call… accumulate the totals yourself."*

<!-- anchor: rf10rh9z -->
### Cache fields

`cacheReadInputTokens` and `cacheCreationInputTokens` are **subsets** of `inputTokens`, not separate buckets (OpenAI convention; the claude-code adapter normalizes Anthropic's three additive fields to match). To compute "fresh" input billed at the full rate:

```ts
const fresh = usage.inputTokens - (usage.cacheReadInputTokens ?? 0) - (usage.cacheCreationInputTokens ?? 0);
```

Per-adapter coverage: codex surfaces `cacheReadInputTokens`; claude-code surfaces both; gemini and opencode currently surface neither.

<!-- anchor: ybzh3jgh -->
### Helpers

All exported from `@inharness-ai/agent-adapters`:

| Helper                                             | Purpose                                                                  |
|----------------------------------------------------|--------------------------------------------------------------------------|
| `addUsage(a, b)` / `sumUsage(...)` / `sumUsageFromEvents(events)` | Aggregate per-call usage across turns (BILLING totals)         |
| `subtractUsage(a, b)`                              | Field-wise floored subtraction (used internally by codex; exposed for symmetry) |
| `contextSize(usage)`                               | `usage.inputTokens + usage.outputTokens` of the given usage — not equal to `result.contextSize` on claude-code (0.22.0+), whose `result.usage` is a turn sum |
| `getModelContextWindow(architecture, model)` / `MODEL_CONTEXT_WINDOWS` | Per-model context-window caps (returns `undefined` for unknown models)  |

All are pure, stateless, and never mutate their inputs.

<!-- anchor: wuws6tre -->
### Cross-process resume (codex only)

Codex's underlying SDK reports session-level cumulative usage (issue [openai/codex#17539](https://github.com/openai/codex/issues/17539)); the adapter converts it to per-`execute()` delta via a module-scoped LRU. In a single long-running process this is transparent. If your runtime spawns a new Node process per `execute()` call (per-request workers, serverless, CLI invoked per turn), pass the prior turn's raw cumulative as `priorUsage` so the per-call delta stays accurate:

```ts
const r2 = await adapter.execute({
  prompt: '...',
  resumeSessionId,
  priorUsage: priorTurnRawCumulative, // your own bookkeeping
});
```

Without `priorUsage` in a cross-process setup, the first resumed turn after each restart returns the full session cumulative as `result.usage` — a known artifact, documented in `.claude/skills/codex-sdk/SKILL.md` quirk #9. Other adapters ignore `priorUsage` (their SDKs already report per-call).

<!-- anchor: xs83kh4d -->
## Factory API

```ts
// Base signature
createAdapter(architecture: string): RuntimeAdapter;

// With provider backend
createAdapter(architecture: string, providerConfig: ProviderConfig): RuntimeAdapter;

interface ProviderConfig {
  provider: string;    // provider name (e.g. 'minimax', 'ollama')
  apiKey?: string;     // API key (falls back to env vars)
  baseUrl?: string;    // base URL override
  model?: string;      // model name override
  [key: string]: unknown; // provider-specific options (e.g. region)
}
```

<!-- anchor: wpnoszxt -->
## Custom adapters

Register your own adapters for any agent architecture:

```ts
import { registerAdapter, createAdapter } from '@inharness-ai/agent-adapters';
import type { RuntimeAdapter } from '@inharness-ai/agent-adapters';

class AiderAdapter implements RuntimeAdapter {
  architecture = 'aider';
  abort() { /* ... */ }
  async *execute(params) { /* yield UnifiedEvent */ }
}

registerAdapter('aider', () => new AiderAdapter());

const adapter = createAdapter('aider');
```

<!-- anchor: 8ct21odo -->
## Contract testing

Validate that your custom adapter produces correct event sequences:

```ts
import { assertSimpleText, assertToolUse, assertThinking, assertMultiTurn } from '@inharness-ai/agent-adapters/testing';

const result = await assertSimpleText(myAdapter.execute(params));
console.log(result.passed); // true/false
console.log(result.assertions); // detailed per-assertion results
```

`assertCompactionOrdering(events)` (added in 0.22.0) checks that every `compact_failed` comes before its turn's `result` and fails a second `compact_started` while a compaction is still open (not yet closed by a `compact`, `compact_failed`, `result` or terminal `error`); it accepts several `compact` events in one turn and a `compact` with no `compact_started` before it. `assertSimpleText`, `assertToolUse`, `assertThinking`, `assertMultiTurn` apply the same check.

<!-- anchor: 41iwfwn9 -->
## Auth per adapter

| Adapter | Default auth | With provider |
|---|---|---|
| claude-code | SDK manages internally (OAuth, cached credentials, or `ANTHROPIC_API_KEY`) | Provider sets env vars via `custom_env` |
| codex | `OPENAI_API_KEY` env var, or local ChatGPT OAuth via `codex login` (`~/.codex/auth.json`) | `providerConfig.apiKey` or `codex_apiKey` in architectureConfig |
| opencode | `OPENROUTER_API_KEY` env var + `opencode` CLI in PATH | `providerConfig.apiKey` or `opencode_apiKey` in architectureConfig |
| gemini | `GOOGLE_API_KEY` or `GEMINI_API_KEY` env var | — |

<!-- anchor: x6pg09i5 -->
## RuntimeExecuteParams

```ts
interface RuntimeExecuteParams {
  prompt: string;                              // conversation prompt
  systemPrompt: string;                        // system prompt
  model: string;                               // model alias or full model ID
  autoApproveTools?: string[];                 // tools usable without an approval prompt (NEVER restricts)
  disallowedToolGroups?: ToolGroup[];          // built-in capability classes this run may not use — see "Tool gating"
  keepToolGroups?: ToolGroup[];                // allow-shaped: deny every group NOT named here — see "Tool gating"
  subagents?: SubagentDefinition[];            // consumer-defined helper agents
  subagentsExclusive?: boolean;                // delegation may start only the agents in `subagents`
  builtinMCPServers?: string[];                // builtin MCP server names (consumer hint)
  allowedMCPTools?: string[];                  // allowed MCP tools (consumer hint)
  mcpServers?: Record<string, McpServerConfig>; // MCP servers — adapters read this
  skills?: InlineSkill[];                      // inline skills materialized to a tmpdir for this call
  cwd?: string;                                // working directory
  resumeSessionId?: string;                    // session resumption
  priorUsage?: UsageStats;                     // codex cross-process resume only — see "Token usage"
  streamingInput?: boolean;                    // open input channel for pushMessage() — see "Mid-turn message injection"
  maxTurns?: number;                           // max conversation turns (claude-code: cumulative across resume)
  timeoutMs?: number;                          // absolute backstop from run start; absent = no bound
  idleTimeoutMs?: number;                      // idle clock: advances only while nothing is outstanding
  toolCallTimeoutMs?: number;                  // cap on ONE tool call; absent = no timer
  subagentTimeoutMs?: number;                  // cap on ONE open subagent; absent = no timer
  architectureConfig?: Record<string, unknown>; // architecture-specific config
}
```

`builtinMCPServers` and `allowedMCPTools` are consumer-level hints — the consumer (e.g. orchestrator) resolves them into concrete `mcpServers` entries before calling the adapter. Adapters only read `mcpServers`.

### Tool gating — `disallowedToolGroups` / `keepToolGroups`

Remove whole **classes** of built-in capability from a single run, declared once in
engine-neutral terms and realized by each adapter with its own SDK primitive.

```ts
type ToolGroup =
  | 'shell' | 'skills' | 'file-read' | 'file-write' | 'web'
  | 'delegation' | 'orchestration' | 'product-surface' | 'product-files'
  | 'mcp-resources';

await collectEvents(adapter.execute({
  prompt: 'Summarise this repo.',
  systemPrompt: 'You are a code reviewer.',
  model: 'sonnet-4.6',
  disallowedToolGroups: ['shell', 'file-write'],
}));
```

| group | covers |
|---|---|
| `shell` | executing an OS command in any form, including background-process inspection and any general-purpose code-execution tool |
| `skills` | invoking a skill — loading a bundle of instructions the run was given or discovered (claude-code `Skill`). Denied with `shell` on every adapter — see below. Added in 0.21.0 |
| `file-read` | reading, listing or searching files |
| `file-write` | creating, editing or deleting files, and persisting memory |
| `web` | fetching URLs and web search |
| `delegation` | spawning, listing or messaging a helper agent of this run (claude-code `Agent`/`Task`, `SendMessage`, `ListAgents`/`ListPeers`) — added in 0.9.12 |
| `orchestration` | launching agent work of its own, outside this run's helpers (claude-code `Workflow`, `RemoteTrigger`) |
| `product-surface` | addressing a human UI, the account or the host product rather than the task, without moving files (claude-code `EnterPlanMode`/`ExitPlanMode`, `ReportFindings`, `SendFeedback`, `ClaudeDesign`, onboarding, notifications, skill and goal proposals) |
| `product-files` | product tools that move local files to or from a human UI, the account or a remote design or project surface, at a path the run does not bound (claude-code `SendUserMessage`/`Brief`, `Artifact`, `DesignSync`, `Projects`). On claude-code a `file-read` or `file-write` deny implies it, and path-scope hides it at both strengths. Added in 0.21.0 |
| `mcp-resources` | the engine's **own** built-ins about MCP: listing and reading a server's resources, refreshing the MCP tool list (claude-code `ListMcpResources(Tool)`, `ReadMcpResource(Tool)`, `ReadMcpResourceDir(Tool)`, `RefreshMcpTools`). A consumer's `mcp__*` tools are never in a group |

Every built-in an adapter knows is classified by exact name: into one group, into the
**core** (tools the run itself depends on — on claude-code task tracking, enabled through
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` unless a `custom_env` entry overrides it, `ToolSearch` and
`AskUserQuestion` — never gated; `AskUserQuestion` is in the catalog only with `onUserInput`
wired), or into the adapter-suppressed list. On claude-code
every shell alias (`TaskOutput`/`TaskStop` and their old spellings, `Monitor`, `REPL`) is a
`shell` member, and the skill tool `Skill` is the `skills` member. A name the adapter does
not know is blocked under any deny.

The whole vocabulary of the installed version is exported as `ALL_TOOL_GROUPS`
(`TOOL_GROUPS` stays as a deprecated alias of the same constant).

> **The union keeps widening.** 0.9.12 added `delegation`; 0.15.0 added
> `orchestration`, `product-surface` and `mcp-resources`; 0.21.0 adds `skills` and
> `product-files`. A consumer
> that `switch`es exhaustively on `ToolGroup` must add an arm for each.

Denying `delegation` closes the delegation surface directly instead of relying on
deny-propagation into each spawned helper. Denying any *other* group leaves it intact, so a
gated run can still continue a subagent it already spawned. On opencode a `file-read` deny
**also** denies `delegation` (the server folds delegation into its read permission). On
claude-code the task inspector/stopper (`TaskOutput` / `TaskStop`) is one tool for shells and
subagents alike and is classified `shell`: a run that denies `shell` cannot read its
subagents' task output either.

**It is fail-closed.** An adapter with no primitive for a requested group **refuses the
run before dispatch** — you get a single `{ type: 'error', error: AdapterToolPolicyError,
phase: 'init' }` and nothing is dispatched. There is no partial application: the
enforceable groups are *not* applied on their own. An unknown group string refuses too,
rather than being silently dropped.

Absent or `[]` denies nothing — no group is gated (claude-code still applies its always-on
scheduling suppression, see *Rules worth knowing*).

#### `shell ⇒ skills` — a `shell` deny also denies `skills`

A skill can drive the shell, so on **every** adapter a `shell` deny — named, from the
plan-mode preset, or from the `keepToolGroups` complement — also denies `skills`. The
implication is one-way: a `skills` deny never denies `shell`. `probeToolGating()` reports the
added group as an extra record with `impliedBy: ['shell']`:

```ts
probeToolGating('claude-code', ['shell']);
// [ { group: 'shell', ... },
//   { group: 'skills', enforceable: true, strength: 'soft', escapeSurfaces: [...], impliedBy: ['shell'] },
//   { group: 'orchestration', enforceable: true, strength: 'soft', escapeSurfaces: [...], impliedBy: ['shell'] } ]
```

Where `skills` has members but no primitive (opencode only — gemini removes `activate_skill`
through `excludeTools`), the two directions differ:

- a **requested** `skills` deny — named in `disallowedToolGroups`, or reached because
  `keepToolGroups` leaves `skills` out — **refuses the run** like any unenforceable group;
- the `skills` a `shell` deny **implies** is accepted: the `shell` deny is applied, and the
  implied record is reported `{ enforceable: true, strength: 'soft' }` with the escape surface
  `implied group with no primitive on this adapter; its members stay offered` — the skill
  tool stays available.

On codex there is no skill tool at the pin, so a `skills` deny is accepted as memberless.

#### `keepToolGroups` — the upgrade-safe form

`disallowedToolGroups` names what to take away, so it only ever covers the groups you knew
about when you wrote it. When a later version adds a group, a run that denied "everything
but reads" by listing groups silently keeps the new one. `keepToolGroups` names what to
**keep** instead: the run denies every group of the installed `ALL_TOOL_GROUPS` that is not
named in it — including any group a future version adds.

```ts
adapter.execute({
  ...params,
  keepToolGroups: ['file-read', 'web'], // everything else, present and future, is denied
});
```

- `keepToolGroups: []` keeps **only the core** — every group is denied. Note the asymmetry:
  `disallowedToolGroups: []` denies nothing.
- It desugars into the deny and is **unioned** with `disallowedToolGroups` and the plan-mode
  preset. **Deny wins**: a group that is both kept and denied is denied; `keepToolGroups`
  never re-admits anything.
- An unknown group string in it refuses the run with `AdapterToolPolicyError`, like in
  `disallowedToolGroups`.
- It is fail-closed like any deny: on codex, which refuses `shell` and `file-read`, a keep
  list must name both or the run is refused; on opencode, which refuses a
  requested `skills` deny, it must name `skills`. If it leaves `shell` out, the `skills`
  deny that `shell` deny implies is accepted: `skills` is reported soft and the skill tool
  stays offered.
- It must not name a group path-scope hides unless `autoApproveTools` restores at least one
  of its identifiers — see *Path-scope hides what it cannot bound* below.

#### `subagentsExclusive` — only your own helpers

With `delegation` kept, claude-code's spawning tool accepts the SDK's built-in agent types
as well as your `subagents` definitions. `subagentsExclusive: true` closes that: a spawn
whose agent type does not name one of your definitions exactly is refused at call time,
before any helper starts (claude-code enforces it in its unconditional `PreToolUse` hook,
which holds under `bypassPermissions` and over an `Agent` named in `autoApproveTools`).

It refuses the run before dispatch with `AdapterToolPolicyError` (its `subagentsExclusive`
field says why) when there are no `subagents` definitions (`'no-definitions'`), when the
adapter cannot tell a definition from a built-in agent type (`'unsupported'` — every adapter
but claude-code), or when the hook is not authoritative at the pinned SDK
(`'hook-not-authoritative'`). It refuses rather than warns: a silently inert flag would be
worse than none.

#### claude-code: a capability deny also denies `orchestration`

Agents started by `Workflow` or `RemoteTrigger` are not this run's helpers: the deny
propagation into subagent definitions does not reach them, and neither does
`subagentsExclusive`. Left callable, they would launder any deny. So on claude-code a deny
of `shell`, `file-read`, `file-write`, `web` or `delegation`, or `subagentsExclusive: true`,
**also denies `orchestration`**. `probeToolGating()` reports the added group as an extra
record carrying `impliedBy` — the groups or the field (`'subagentsExclusive'`) that imply it:

```ts
probeToolGating('claude-code', ['web'], { subagentsExclusive: true });
// [ { group: 'web', ... },
//   { group: 'orchestration', enforceable: true, strength: 'soft', escapeSurfaces: [...],
//     impliedBy: ['web', 'subagentsExclusive'] } ]
```

The optional third argument carries `subagentsExclusive` and the path-scope inputs
(`pathScope`, `pathFields`, `autoApproveTools` — see *Know before you dispatch*); the
two-argument call is unchanged.
With no capability group, no `delegation` and no `subagentsExclusive`, nothing implies the
deny — request `orchestration` yourself if the run must not start agents of its own. On
opencode `impliedBy: ['file-read']` marks the `delegation` deny a `file-read` deny implies.
Both implications are adapter-local: no other adapter has orchestration tools. Only
`shell ⇒ skills` holds on every adapter.

#### Know before you dispatch

Strength is a separate axis from the capability bool. `architectureCapabilities(arch).toolGating`
only says *some* mechanism exists; call `probeToolGating()` — synchronous, pre-dispatch —
for the per-group truth:

```ts
import { probeToolGating } from '@inharness-ai/agent-adapters';

for (const r of probeToolGating('codex', ['shell', 'web'])) {
  console.log(r.group, r.enforceable, r.strength, r.escapeSurfaces);
}
// shell false none []
// web   true  hard []
```

- `hard` — enforced outside the model (OS sandbox posture, or a server-side refusal before execution).
- `soft` — the tool is removed from the model's catalog. A model-behaviour gate, not a sandbox.
- `none` — no primitive; requesting this group refuses the run.

A group with a documented escape surface is **never** reported `hard` — the probe reports
`soft` and names the surface.

The third argument takes the run context the result depends on:

| option | meaning |
|---|---|
| `subagentsExclusive` | claude-code: implies an `orchestration` deny |
| `pathScope` | the path-scope strength the run will get **after degradation** (`'soft'` / `'hard'` / `'none'`, as `probePathScope()` or `adapter_ready` reports it); `soft`/`hard` adds one record per group path-scope hides |
| `pathFields` | the path fields the run declares (`'allowedPaths'`, `'disallowedPaths'`); a hidden group's record names them in `impliedBy` |
| `autoApproveTools` | the run's `autoApproveTools`; an entry naming an identifier of a hidden group is reported in that group's `restoredBy` |

```ts
probeToolGating('claude-code', [], {
  pathScope: 'soft',
  pathFields: ['allowedPaths'],
  autoApproveTools: ['Bash'],
});
// [ { group: 'shell', enforceable: true, strength: 'soft', escapeSurfaces: [...],
//     impliedBy: ['allowedPaths'], restoredBy: { field: 'autoApproveTools', tools: ['Bash'] } },
//   { group: 'skills', enforceable: true, strength: 'soft', escapeSurfaces: [...], impliedBy: ['allowedPaths'] },
//   { group: 'orchestration', enforceable: true, strength: 'soft', escapeSurfaces: [...], impliedBy: ['allowedPaths'] },
//   { group: 'product-files', enforceable: true, strength: 'soft', escapeSurfaces: [...], impliedBy: ['allowedPaths'] } ]
```

Records come in this order: the requested groups, then the groups a deny implies (each with
`impliedBy` naming the implying groups or field), then the groups path-scope hides, in
`ALL_TOOL_GROUPS` order (each with `impliedBy` naming the path fields, and `restoredBy` when
`autoApproveTools` restored any of its identifiers). A group a deny removes is reported
denied and never also hidden.

| adapter | `shell` | `skills` | `file-read` | `file-write` | `web` | `delegation` | `orchestration` | `product-surface` | `product-files` | `mcp-resources` | mechanism |
|---|---|---|---|---|---|---|---|---|---|---|---|
| claude-code | soft | soft | soft | soft | soft | soft | soft | soft | soft | soft | residual allow-list on `options.tools` + `disallowedTools` backstop |
| codex | **refuses** | soft¹ | **refuses** | hard (coarse) | hard | soft¹ | soft¹ | soft¹ | soft¹ | soft¹ | `sandboxMode: 'read-only'` + the web-search toggle |
| opencode | hard | **refuses**² | hard | hard | hard | hard | soft¹ | soft¹ | soft¹ | soft¹ | server-side `permission` buckets with a `'*'` default |
| gemini | soft | soft (`activate_skill`) | soft | soft | soft | soft | soft¹ | soft¹ | soft¹ | soft¹ | `excludeTools`, applied when the tool registry is built |

¹ **Memberless.** The adapter has no tool in that group at its pinned SDK, so there is nothing
to remove: the deny is **accepted** (it does not refuse the run) and reported `soft` with the
escape surface `no member at this pin; a member added by a peer-SDK bump is not gated until
the mapping names it`. Only a group that has members but no primitive (`refuses` above)
refuses the run. A codex `delegation` deny used to refuse; it is now accepted this way.

² **No primitive for the skill tool.** opencode has a `skill` tool but no confirmed permission
bucket for it. A requested `skills` deny — named, or left out of `keepToolGroups` — refuses
the run. The `skills` deny a `shell` deny implies is accepted and reported `soft`, and the
skill tool stays offered (see `shell ⇒ skills` above).

On gemini `skills` maps to the skill-activation tool `activate_skill`, excluded from the tool
registry like the other groups: a requested `skills` deny (named, left out of
`keepToolGroups`, or implied by a `shell` deny, plan mode included) excludes it and is
reported `soft`. Until 0.21.0 gemini refused a requested `skills` deny.

On gemini a `file-read` deny alone is still bypassable through the SDK's own
`codebase_investigator` subagent — deny `delegation` too for a read boundary.

#### Plan mode is a preset over this

`planMode: true` desugars into `disallowedToolGroups: ['file-write', 'shell']` (reads and
web stay available — plan mode must still be able to research, and `delegation` stays
available so it can hand that research to a helper) and inherits the
fail-closed posture. Preset and explicit groups are **unioned**, so plan mode can be
widened but never weakened. The exported constant is `PLAN_MODE_DENY_GROUPS`.

On every adapter the preset's `shell` deny implies `skills`; on opencode that implied deny is
accepted and the skill tool stays offered, on gemini it excludes `activate_skill` (see
`shell ⇒ skills` above). On claude-code the preset's `shell` deny also implies
`orchestration`, and its `file-write` deny implies `product-files` (the file-read/file-write
implication), so a plan-mode run loses `SendUserMessage`/`Brief`, `Artifact`, `DesignSync` and
`Projects`. It does not deny `product-surface`: a plan-mode run keeps `EnterPlanMode` and
`ExitPlanMode` unless you deny `product-surface` yourself.

#### Rules worth knowing

- **Four layers, in this order.** (1) The M18 deny — named, from the plan-mode preset, from
  the `keepToolGroups` complement, or added by an implication — wins: neither
  `autoApproveTools` nor a path-scope allow rule re-admits a denied tool. (2) Path-scope
  hides the groups its gate cannot bound at the strength the run gets after degradation;
  hiding is not a deny and fires no implication, and a group already denied in layer 1 is
  reported denied, not hidden. (3) `autoApproveTools` restores single identifiers of a hidden
  group. (4) A group `keepToolGroups` names that layer 2 hides and layer 3 restores nothing of
  refuses the run. See *Path-scope hides what it cannot bound*.
- **Built-ins only.** An MCP tool is never denied by group — names are opaque and cannot be
  reliably classified. A filesystem MCP server survives a `file-read` + `file-write` deny;
  the remedy is to withhold the server.
- Denying `file-read`/`file-write` while `shell` stays available emits one `warning`: it is
  not a filesystem boundary, because the shell reaches the same files.
- With `shell` denied there is no background-task capability: no `background_task_*` events
  and `result.backgroundTasks` is never populated. On claude-code a group path-scope hides
  removes the task kinds its tools start — a hidden `shell` the shell and monitor tasks, a
  hidden `orchestration` the workflow tasks — and a restored identifier brings back only the
  kind it starts (`Bash` → shell, `Monitor` → monitor, `Workflow` → workflow).
- **claude-code never offers the harness scheduling tools** (`ScheduleWakeup`, `CronCreate`,
  `CronList`, `CronDelete`) — on every run and to every subagent, with no config to turn it
  back on. Under headless drive they are inert: the session closes at `result` and the
  scheduled work is lost silently. They are removed from `autoApproveTools` if listed there.
  The exported list is `CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS`. `Monitor` is not affected.
- **claude-code never offers `McpTaskCheck`, `SavePlugin`, `SendToProject` or
  `SendToProjectContext` either** — unclassified engine tools that SDK 0.3.358 advertises
  without an input schema, so what they reach is unknown. The last two appear only when
  `canUseTool` is installed, i.e. with `onUserInput`/`onElicitation`. They are removed
  through `disallowedTools` on every run and to every subagent, with no config to turn
  them back on. The exported list is `CLAUDE_CODE_UNCLASSIFIED_ENGINE_TOOLS`;
  `CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS` is the union of both lists.
- `disallowedToolGroups` is **immutable on resume** — and because plan mode is a preset over
  it, flipping `planMode` on resume is a violation through the same check.
- `keepToolGroups` is immutable on resume too, compared as the set you passed (order and
  duplicates do not matter). Its presence is part of the value: adding or dropping the field
  on resume is a violation even when the resolved deny set is the same, and `[]` differs from
  absent. `subagentsExclusive` is immutable, and while it is `true` so is the set of
  `subagents` names. Implied groups (`impliedBy`) are never compared.

### Path scoping — `allowedPaths` / `disallowedPaths`

Bound where the agent's file tools may read and write: `cwd ∪ allowedPaths`, minus
`disallowedPaths` (`disallowedPaths` > `allowedPaths` > `cwd`). Whether an adapter honors
the fields is `architectureCapabilities(arch).pathScope`; the enforcement strength (hard: OS
sandbox for subprocesses on top of the permission rules; soft: permission rules only) is
reported by `probePathScope()` and by the `adapter_ready` event. An
adapter that cannot honor them emits a one-shot `warning` and runs unscoped. Both fields are
immutable on resume.

**What hard means on claude-code.** Both strengths run the same permission mechanism:
`permissionMode: 'dontAsk'` (default-deny) with `Read(…)`/`Edit(…)` allow rules for
`cwd ∪ allowedPaths`, `Read(…)`/`Edit(…)` deny rules for `disallowedPaths`, one
`mcp__<server>__*` rule per server you pass, and a by-name `allow` rule for every reach-free
built-in still offered (never `AskUserQuestion`, which the hook answers). `Edit(…)` also
bounds `Write`, so no `Write(` rule is generated. A confirmed hard gate (opt-in
`claude_sandbox.enabled` on a host with bubblewrap or seatbelt) keeps all of that, extends the
by-name rules to `Bash`, `Monitor`, `REPL` and `Skill`, and adds `options.sandbox`, which
bounds **subprocesses** at the OS level (managed allow-read confinement included). The
built-in file tools stay bounded by the permission rules at both strengths; they are not
OS-enforced. A hard request on a host with no OS sandbox degrades to soft with a `warning`:
the gate is model-visible and its subprocesses are no longer OS-bounded. On codex, hard is the
OS sandbox posture.

**MCP servers are outside the scope.** Path-scope bounds the built-in file tools, not the
servers you pass in `mcpServers`: no strength, soft or hard, withholds a server you passed,
and its file reach is not bounded by the scope. On claude-code under soft scope every
supplied server stays callable. To keep files out of a server's reach, do not pass the
server.

#### Path-scope hides what it cannot bound

A built-in whose reach no surface of the gate bounds — a shell, a skill that can drive one,
an orchestrator that launches agents outside the run — would walk past the scope. So
path-scope **hides the whole group** of such a tool, at the strength the run gets **after
degradation** (a hard request on a host with no OS sandbox runs soft and hides the soft set):

| adapter | soft gate hides | hard gate hides |
|---|---|---|
| claude-code | `shell`, `skills`, `orchestration`, `product-files` (`Bash`, `Monitor`, `REPL`, `Skill`, `Workflow`, `RemoteTrigger`, `SendUserMessage`/`Brief`, `Artifact`, `DesignSync`, `Projects` are unbounded under permission rules) | `orchestration`, `product-files` (the OS sandbox bounds the subprocesses of `Bash` and `Monitor`, so `shell` and `skills` stay offered; nothing bounds the agents `Workflow` and `RemoteTrigger` launch nor the files the `product-files` tools move) |
| gemini | `shell` (`run_shell_command` and the background-process tools) and `skills` (`activate_skill`, which can load skills discovered outside `cwd`); `save_memory` is also withheld under any scope — it writes the global `~/.gemini/GEMINI.md` — but `write_file` and `replace` stay, so `file-write` is not hidden | — (gemini's gate is soft) |
| codex | — (codex has no soft gate) | — (the OS sandbox bounds writes to `cwd ∪ allowedPaths`; `disallowedPaths` is not enforced, with a `warning`) |
| opencode | — (path-scope is not honoured) | — |

Hiding is not a deny: it fires no implication (a hidden `shell` does not deny `skills` or
`orchestration`), and a group a deny already removes is reported denied, not hidden. The
other groups stay callable: on claude-code at either strength the file tools ride the path
rules, and the web, delegation, `mcp-resources`, worktree and `product-surface` tools
(`ClaudeDesign` and the plan-mode tools included) are offered. Consumer MCP tools are never
hidden.

Whether the sandbox reaches `REPL` and `Skill` at hard is not verified yet; they count as
bounded until it is. Should it turn out not to reach them, path-scope will hide `shell` and
`skills` at hard as well.

**`autoApproveTools` restores single identifiers.** Naming an identifier of a hidden group in
`autoApproveTools` brings back that identifier only — visible and callable, with a reach the
scope does not bound, by your choice. Its siblings stay hidden (restoring `Bash` does not
restore `Monitor`; an alias is a name of its own), a subagent keeps a restored tool its
definition names, and nothing a deny removed is ever restored. The probe reports it as
`restoredBy: { field: 'autoApproveTools', tools: [...] }` on the hidden group's record (see
*Know before you dispatch*). **gemini cannot restore**: it has no auto-approval primitive and
ignores `autoApproveTools` with a warning, so a hidden group stays hidden there.

**A kept group that stays hidden refuses the run.** If `keepToolGroups` names a group
path-scope hides and `autoApproveTools` restores none of its identifiers, the run is refused
before dispatch with `AdapterToolPolicyError`. The error's message names each such group
with the identifiers that could restore it (none on gemini) and both ways out; these are
not exposed as structured fields on the error. One restored
identifier is enough. The ways out: leave the group out of `keepToolGroups`, or restore the
identifiers you want — on gemini only the first. The check is judged on the
post-degradation strength, and never fires for `disallowedToolGroups` alone or for a kept
group a deny already removes (a preset, or `shell ⇒ skills` under `keepToolGroups:
['skills']`).

**Orchestration agents are outside the scope.** The agents an orchestration tool launches
run outside the subagent propagation that carries the parent's allow/deny rules to a
subagent, so the filesystem ceiling does not reach them. That is why path-scope hides
`orchestration` on claude-code at both strengths; restoring `Workflow` or `RemoteTrigger`
through `autoApproveTools` reopens that hole by your choice. If the ceiling must hold for
every agent the run can start, deny `orchestration` (`disallowedToolGroups:
['orchestration']`) rather than relying on hiding; on claude-code a `shell`, `file-read`,
`file-write`, `web` or `delegation` deny implies it.

<!-- anchor: xnf2ezp3 -->
### Architecture-specific config

| Key | Adapter | Description |
|---|---|---|
| `claude_thinking` | claude-code | `{ type: 'enabled', budgetTokens?: number }` |
| `claude_effort` | claude-code | `'low' \| 'medium' \| 'high' \| 'max'` |
| `claude_usePreset` | claude-code | `true \| 'claude_code' \| string` — use SDK preset system prompt; `systemPrompt` becomes `append` |
| `custom_env` | claude-code | `Record<string, string>` — custom env vars merged into SDK options (set by providers) |
| `ollama_baseUrl` | claude-code | Ollama API base URL (legacy — prefer `provider: 'ollama'`) |
| `codex_sandboxMode` | codex | `'read-only' \| 'workspace-write'` |
| `codex_reasoningEffort` | codex | `'minimal' \| 'low' \| 'medium' \| 'high' \| 'xhigh'` |
| `codex_baseUrl` | codex | Custom API base URL (set by providers) |
| `codex_apiKey` | codex | Custom API key (set by providers) |
| `opencode_temperature` | opencode | Temperature (0-2) |
| `opencode_topP` | opencode | Top-P sampling |
| `opencode_providerID` | opencode | Override provider ID (e.g. `'anthropic'` for MiniMax) |
| `opencode_baseUrl` | opencode | Custom provider base URL |
| `opencode_apiKey` | opencode | Custom API key |
| `opencode_model` | opencode | Override model string (e.g. `'anthropic/MiniMax-M2.7'`) |
| `gemini_thinkingBudget` | gemini | Thinking token budget |
| `gemini_temperature` | gemini | Temperature (0-2) |

<!-- anchor: glbinxd5 -->
## Examples

```
examples/
  claude-code/
    simple.ts              # Basic prompt → stream
    thinking.ts            # Extended thinking
    ollama-local.ts        # Local Ollama backend
    mcp-sdk-tools.ts       # SDK's createSdkMcpServer + tool()
    streaming-input.ts     # Mid-turn pushMessage() into a live session
  codex/
    sandbox.ts             # Sandboxed execution
  opencode/
    openrouter.ts          # OpenRouter integration
  gemini/
    thinking.ts            # Gemini thinking config
  advanced/
    mcp-servers.ts         # Stdio MCP servers across adapters
    mcp-in-process.ts      # In-process MCP server with createMcpServer
    mcp-mixed-servers.ts   # Mixing stdio + in-process servers
    swap-adapter.ts        # Same prompt, different adapters
    observer-pattern.ts    # Stream observers
    session-resumption.ts  # Session resume
    streaming-utilities.ts # collectEvents, filterByType, etc.
    timeout-and-abort.ts   # Timeout and manual abort
```

<!-- anchor: 9l76joh3 -->
## License

MIT
