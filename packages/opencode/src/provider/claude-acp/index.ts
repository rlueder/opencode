import type { LanguageModelV3 } from "@ai-sdk/provider"
import { ClaudeAcpLanguageModel, CLAUDE_ACP_PROVIDER_ID } from "./model"

export { ClaudeAcpLanguageModel, CLAUDE_ACP_PROVIDER_ID }

export interface ClaudeAcpProvider {
  languageModel(modelId: string): LanguageModelV3
}

// Cache per modelId so that fields attached by session/llm.ts persist across
// stream calls on the same identity.
export function createClaudeAcp(_options?: Record<string, unknown>): ClaudeAcpProvider {
  const cache = new Map<string, ClaudeAcpLanguageModel>()
  return {
    languageModel(modelId: string): LanguageModelV3 {
      let existing = cache.get(modelId)
      if (!existing) {
        existing = new ClaudeAcpLanguageModel(modelId)
        cache.set(modelId, existing)
      }
      return existing
    },
  }
}
