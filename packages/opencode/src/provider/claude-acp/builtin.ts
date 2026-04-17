import type { Info, Model } from "../provider"
import { ModelID, ProviderID } from "../schema"

export const CLAUDE_ACP_NPM = "@agentclientprotocol/claude-agent-acp"

type StaticEntry = { id: string; name: string; context: number; output: number }

// Fallback catalog used until the subprocess advertises its actual models via
// newSession's `availableModels`; see subprocess.ts readModelCache.
const STATIC_MODELS: StaticEntry[] = [
  { id: "claude-opus-4-5", name: "Claude Opus 4.5 (Max)", context: 200_000, output: 32_000 },
  { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5 (Max)", context: 200_000, output: 64_000 },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5 (Max)", context: 200_000, output: 32_000 },
]

function buildModel(id: string, name: string, context: number, output: number): Model {
  return {
    id: ModelID.make(id),
    providerID: ProviderID.make("claude-acp"),
    api: { id, url: "", npm: CLAUDE_ACP_NPM },
    name,
    family: "claude",
    capabilities: {
      temperature: false,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context, output },
    status: "active",
    options: {},
    headers: {},
    release_date: "",
    variants: {},
  }
}

export function claudeAcpProviderInfo(
  discovered: ReadonlyArray<{ modelId: string; name: string; description?: string | null }> = [],
): Info {
  const models: Record<string, Model> = {}
  for (const m of STATIC_MODELS) models[m.id] = buildModel(m.id, m.name, m.context, m.output)
  for (const d of discovered) {
    if (models[d.modelId]) continue
    models[d.modelId] = buildModel(d.modelId, d.name || d.modelId, 200_000, 32_000)
  }
  return {
    id: ProviderID.make("claude-acp"),
    name: "Claude (ACP / Max subscription)",
    source: "custom",
    env: [],
    options: {},
    models,
  }
}
