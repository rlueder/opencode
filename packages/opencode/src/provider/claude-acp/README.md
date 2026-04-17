# claude-acp provider

Routes opencode turns through the [`@agentclientprotocol/claude-agent-acp`](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp) subprocess so users on a **Claude Max** subscription can use their subscription entitlement inside opencode.

## Why a subprocess

Claude Max is not exposed as a plain bearer token, so `@ai-sdk/anthropic` cannot talk to it directly. The Claude Agent SDK runs the Max OAuth + refresh flow itself and speaks the Agent Client Protocol (ACP) over stdio. We spawn it once per opencode process and forward prompts/notifications.

## Architecture

opencode's provider abstraction is model-level (`LanguageModelV3`); ACP is agent-level (the subprocess runs the turn loop, owns session memory, drives tools itself). We wrap the agent-level backend as a `LanguageModelV3` subclass, mirroring the `GitLabWorkflowLanguageModel` pattern already used in `session/llm.ts`.

```
user turn
  → ClaudeAcpLanguageModel.doStream()
  → ACP session/prompt
  → claude-agent-acp subprocess (drives Claude Max, runs tools)
  → session/update notifications
  → translate.ts maps to AI-SDK v3 stream parts
  → opencode TUI
```

Permission requests from the subprocess are brokered through opencode's `Permission.Service` so tool approvals flow through the normal UI.

## Files

| File | Role |
|------|------|
| `model.ts` | `LanguageModelV3` facade; `sessionID`, `approvalHandler`, etc. are attached by `session/llm.ts`. |
| `subprocess.ts` | One shared subprocess per opencode process; `getSharedClaudeAcp()`, `setSessionModel`, `probeAuthMethods`. |
| `translate.ts` | Maps ACP `SessionNotification` → AI-SDK v3 `LanguageModelV3StreamPart`, and prompt → ACP `ContentBlock[]`. |
| `builtin.ts` | Static + discovered model catalog (fallback list until the subprocess advertises its own via `newSession.availableModels`). |
| `index.ts` | `createClaudeAcp` factory registered in `BUNDLED_PROVIDERS`. |

## User flow

```bash
opencode auth login claude-acp   # probes subprocess auth methods, runs login
# pick claude-acp/claude-sonnet-4-5 (or opus/haiku) in the model picker
```

Tokens live under `~/.claude/` and are managed by the Claude Agent SDK, not by opencode.

## Caveats

- Token usage / cost reporting shows zero (Claude Max is flat-rate).
- `doGenerate` is unsupported; only streaming works.
- The subprocess owns the tool set (Read/Bash/Edit/etc.); opencode does not execute tools locally for this provider.
