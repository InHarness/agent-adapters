<!-- anchor: 5oq2k4d9 -->
# Testing

This library ships two tiers of tests:

| Tier | Purpose | Network | Config | Location |
| --- | --- | --- | --- | --- |
| **Unit / contract** | Fast checks of adapter behaviour against `MockAdapter`; shared assertions for the unified event stream | No | `vitest.config.ts` (excludes `**/e2e/**`) | `src/**/*.test.ts` |
| **E2E** | Hit real vendor SDKs through each adapter (Claude Code, Codex, OpenCode, Gemini) | Yes | `vitest.config.e2e.ts` (120 s timeout, `retry: 0`, loads `.env`) | `src/testing/e2e/*.e2e.test.ts` |

<!-- anchor: 2c8r78v9 -->
## Prerequisites

```bash
npm install
```

- E2E tests auto-load a `.env` file at the repo root (via `loadEnv()` in `vitest.config.e2e.ts`). Put the API keys listed in [Environment variables](#environment-variables) there, or export them in your shell.
- Tests are **auto-skipped** when required env vars are missing — you can safely run `npm run test:e2e` with only some keys set.
- OpenCode E2E requires the `opencode` CLI on `PATH`.

<!-- anchor: mohjlmkp -->
## Unit tests

```bash
npm test                # run all unit / contract tests
npm run test:claude     # filter by filename: adapters/claude-code
npm run test:codex
npm run test:opencode
npm run test:gemini
```

These need no API keys and no external binaries.

<!-- anchor: abgtr4l4 -->
## Adapter normalization tests

Each adapter normalizes its native SDK events into the unified `NormalizedMessage` (with `ContentBlock[]`). These tests verify that mapping without hitting any real vendor API.

| Adapter | Style | File |
| --- | --- | --- |
| `claude-code` | pure-function unit (helpers exported) | `src/adapters/claude-code.normalize.test.ts` |
| `gemini`      | pure-function unit (helpers exported) | `src/adapters/gemini.normalize.test.ts` |
| `codex`       | fixture replay (mocked SDK)           | `src/adapters/codex.normalize.test.ts` |
| `opencode`    | fixture replay (mocked SSE stream)    | `src/adapters/opencode.normalize.test.ts` |

Why two styles? `claude-code` and `gemini` already have isolated normalization helpers (`normalizeContentBlocks`, `normalizeAssistantMessage`, `contentPartsToBlocks`) — testing them directly is the cheapest, most precise option. `codex` and `opencode` interleave normalization with stream/state handling; we test them as black boxes by feeding fixtures of native SDK events through `vi.mock()` and asserting the resulting `result.rawMessages`. Fixtures live under `src/adapters/__fixtures__/` and carry a header noting which SDK version they target.

Common assertion helper (re-used by E2E):

- `assertNormalization(events, expected)` — `src/testing/normalization.ts`, re-exported from `@inharness-ai/agent-adapters/testing`. Walks the flattened `ContentBlock` stream from `result.rawMessages` (optionally filtered by `role`) and asserts the expected blocks appear in order. Fields on each expected block are matched partially.

Coverage matrix — what ends up in `NormalizedMessage.content` per adapter (events emitted on the unified stream may differ; see the adapter skill files for the full event taxonomy):

| Block type   | claude-code | codex | opencode | gemini |
| ---          | ---         | ---   | ---      | ---    |
| `text`       | ✓           | ✓     | ✓        | ✓      |
| `thinking`   | ✓           | —     | ✓        | ✓      |
| `toolUse`    | ✓ (assistant role) | — (events only) | ✓ | n/a |
| `toolResult` | ✓ (user role)      | — (events only) | ✓ | n/a |
| `image`      | —           | —     | —        | ✓      |
| `subagentTaskId` | ✓ (`parent_tool_use_id`) | — | — | partial |

Run only normalization tests:

```bash
npx vitest run normalize
```

E2E tests additionally call `assertNormalization` on the live event stream in their text/tool/thinking scenarios, so the same contract is verified against real SDK output as well.

<!-- anchor: bvr330b2 -->
## E2E tests

```bash
npm run test:e2e                # all four adapters (skips any without keys)
npm run test:e2e:claude         # Claude Code only
npm run test:e2e:codex          # Codex only
npm run test:e2e:opencode       # OpenCode only
npm run test:e2e:gemini         # Gemini only
```

<!-- anchor: cxo9xe0o -->
### Claude — pick a specific model

Claude E2E reads the model from `E2E_CLAUDE_MODEL` (default: `sonnet-4.6`). See `src/testing/e2e/claude-code.e2e.test.ts:45`.

Convenience scripts are already wired up:

```bash
npm run test:e2e:claude:fable-5.1
npm run test:e2e:claude:fable-5
npm run test:e2e:claude:sonnet-5
npm run test:e2e:claude:sonnet-4.6
npm run test:e2e:claude:sonnet-4.5
npm run test:e2e:claude:opus-5
npm run test:e2e:claude:opus-4.8
npm run test:e2e:claude:opus-4.7
npm run test:e2e:claude:opus-4.6
npm run test:e2e:claude:opus-4.5
npm run test:e2e:claude:haiku-4.5
```

Or set the env var yourself:

```bash
E2E_CLAUDE_MODEL=opus-4.7 npm run test:e2e:claude
E2E_CLAUDE_MODEL=claude-sonnet-4-6 npm run test:e2e:claude   # full ID also works
```

To force-skip the Claude E2E suite (e.g. on CI without credentials):

```bash
SKIP_CLAUDE_E2E=1 npm run test:e2e
```

### Claude — live tests from the project commands

An agent working through claude4spec runs live tests with two commands of `.claude4spec/config.json`. Both call `scripts/e2e-claude.mjs`:

| Command | Runs | Limit |
| --- | --- | --- |
| `e2e-claude` | the tests matching `name`, at most 15 | 30 min |
| `e2e-claude-full` | the whole claude-code suite on one model | 60 min |

```bash
node scripts/e2e-claude.mjs --model sonnet-5.6 --window 60000 --name 'compact-manual'
node scripts/e2e-claude.mjs --model sonnet-5.6 --window 60000 --full
```

- **Models:** the newest and the previous alias of each family. The list is the `pattern` of the `model` parameter; update it together with `MODEL_ALIASES`.
- **Exit codes:** `0` no failure and at least one pass, `1` a failure, `2` refused before any test ran (no match, too many matches, wrong arguments), `3` every test was INCONCLUSIVE.
- **INCONCLUSIVE is not a pass.** The model did not meet the test's precondition. Run the test again or on another model.
- **Environment:** the tests keep the Claude login and get no other key: `NPM_TOKEN`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` and every variable of `.env` that is not a Claude login are blanked.
- **Remote Run:** the commands do not work there. The container keeps the model login out of the environment of the agent's process.

<!-- anchor: auc8ss61 -->
### Other adapters — pick a specific model

Codex, OpenCode, and Gemini E2E tests currently hardcode their model inside the test file. To try a different model, either edit the `MODEL` constant at the top of the relevant `*.e2e.test.ts`, or add an env-var override the same way `claude-code.e2e.test.ts` does.

Available aliases per architecture (from `src/models.ts` `MODEL_ALIASES`) — you can also pass a full model ID. `resolveModel()` passes through anything it does not recognize (with a `console.warn` naming the known aliases) rather than throwing: the underlying SDK is the source of truth for what is actually accepted, so a model newer than this catalog still works.

| Architecture | Aliases |
| --- | --- |
| `claude-code` | `fable-5.1`, `fable-5`, `sonnet-5`, `sonnet-4.6`, `sonnet-4.5`, `opus-5`, `opus-4.8`, `opus-4.7`, `opus-4.6`, `opus-4.5`, `haiku-4.5` |
| `claude-code-ollama` | `qwen-coder-32b`, `deepseek-coder`, `codellama-70b`, `llama-3.1-70b` |
| `claude-code-minimax` | `minimax-m2.7` |
| `codex` | `gpt-5.5`, `gpt-5.5-codex`, `gpt-5.5-mini`, `gpt-5.4`, `gpt-5.4-codex`, `gpt-5.4-mini`, `gpt-5`, `gpt-5-codex`, `gpt-5-mini` |
| `opencode-openrouter` | `kimi-k2.6`, `step-3.5-flash`, `ling-2.6-1t-free`, `minimax-m2.7`, `claude-sonnet-4.6`, `hy3-preview-free`, `gemini-2.5-flash`, `nemotron-3-super-free`, `claude-fable-5.1`, `claude-fable-5`, `claude-opus-5`, `claude-opus-4.8`, `claude-opus-4.7`, `claude-sonnet-4`, `claude-opus-4`, `gemini-2.5-pro`, `deepseek-r1` |
| `gemini` | `gemini-3.1-pro`, `gemini-3.1-flash`, `gemini-3.1-flash-lite`, `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.0-flash` |

<!-- anchor: 25dgpmka -->
## Environment variables

| Adapter | Required | Optional |
| --- | --- | --- |
| Claude Code | `ANTHROPIC_API_KEY` (or let the SDK do its OAuth flow) | `E2E_CLAUDE_MODEL`, `SKIP_CLAUDE_E2E` |
| Codex | `OPENAI_API_KEY` | — |
| OpenCode | `OPENROUTER_API_KEY` (+ `opencode` on `PATH`) | — |
| Gemini | `GOOGLE_API_KEY` **or** `GEMINI_API_KEY` | — |

Each E2E file calls `requireEnv(...)` (see `src/testing/e2e/shared.ts:27`) and uses `describe.skipIf(...)` to skip cleanly when keys are absent.

<!-- anchor: yvcm25lw -->
## Running a single file or test

```bash
<!-- anchor: lf1anlet -->
# One file
npx vitest run --config vitest.config.e2e.ts src/testing/e2e/claude-code.e2e.test.ts

<!-- anchor: 2fhk73xl -->
# One test by name (substring match on `it(...)` / `describe(...)`)
npx vitest run --config vitest.config.e2e.ts -t "streams text deltas"

<!-- anchor: 97ajyp8s -->
# Bump the timeout for a slow model
npx vitest run --config vitest.config.e2e.ts --testTimeout 240000 claude-code
```

<!-- anchor: bao0oeda -->
## Writing new tests

**Unit / contract** — import helpers from the public `@inharness-ai/agent-adapters/testing` subpath (exported by `src/testing/index.ts`):

- `MockAdapter`, `createTestParams` — from `src/testing/helpers.ts`
- `assertSimpleText`, `assertToolUse`, `assertThinking`, `assertMultiTurn` — from `src/testing/contract.ts`

**E2E** — reuse `src/testing/e2e/shared.ts` instead of inventing new prompts or assertions:

- Prompts: `SIMPLE_PROMPT`, `TOOL_PROMPT`, `THINKING_PROMPT`, `SUBAGENT_PROMPT`, `PLAN_WRITE_PROMPT`, `USER_QUESTION_PROMPT`
- Stream assertions: `assertSimpleTextStream`, `assertTextDeltas`, `assertResultEvent`, `assertNormalization` (block-level mapping check, see [Adapter normalization tests](#adapter-normalization-tests))
- MCP: `createE2eMcpServer()` (echo tool for tool-use tests)
- Plan-mode helpers: `createPlanModeTmpDir`, `findWriteToolUses`, `assertNoFileCreated`
- User-input scenario: `runUserQuestionScenario`, `assertUserInputRequest`
- Session-resume scenario: `runResumeScenario`, `RESUME_EXPECTED_NUMBER` — runs a memorize-and-recall round-trip; turn 2 resumes via `resumeSessionId` captured from turn 1's `result` event
- Env guard: `requireEnv(...vars)` — returns `true` only when all vars are set

<!-- anchor: sq3qyovw -->
## Troubleshooting

- **Suite reports 0 tests / silently skips** — a required env var is missing. Check the `requireEnv(...)` call at the top of the adapter's E2E file.
- **`AdapterError: Unknown model "<x>" for architecture "<y>"`** — alias typo. The error message lists the valid aliases; full model IDs also work.
- **Timeouts on reasoning models** — default is 120 s; raise with `--testTimeout` or by editing `vitest.config.e2e.ts`.
- **OpenCode E2E fails with "opencode not found"** — install the CLI and make sure it's on `PATH`.
