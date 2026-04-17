import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk"
import { Log } from "@/util"
import { Instance } from "@/project/instance"
import { getSharedClaudeAcp, setSessionModel } from "./subprocess"
import {
  closeOpenBlocks,
  newTranslatorState,
  notificationToStreamParts,
  promptToContentBlocks,
  stopReasonToFinishReason,
} from "./translate"

const log = Log.create({ service: "claude-acp-model" })

export const CLAUDE_ACP_PROVIDER_ID = "claude-acp"

export type ToolExecutor = (
  toolName: string,
  argsJson: string,
  requestID: string,
) => Promise<{ result: string; error?: string | null; metadata?: Record<string, unknown>; title?: string }>

export type ApprovalHandler = (req: RequestPermissionRequest) => Promise<RequestPermissionResponse>

const EMPTY_USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
}

/**
 * LanguageModelV3 shim that routes streaming through an ACP subprocess.
 * Mutable fields are assigned by session/llm.ts per stream call, mirroring
 * the GitLabWorkflowLanguageModel attach pattern.
 */
export class ClaudeAcpLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const
  readonly provider = CLAUDE_ACP_PROVIDER_ID
  readonly modelId: string
  readonly supportedUrls: Record<string, RegExp[]> = {}

  sessionID?: string
  systemPrompt?: string
  toolExecutor?: ToolExecutor | null
  approvalHandler?: ApprovalHandler | null
  sessionPreapprovedTools?: string[]

  constructor(modelId: string) {
    this.modelId = modelId
  }

  async doGenerate(): Promise<never> {
    throw new Error("ClaudeAcpLanguageModel only supports streaming. Use doStream().")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const self = this
    if (!this.sessionID) {
      throw new Error("ClaudeAcpLanguageModel.sessionID not attached — session/llm.ts must wire it before doStream()")
    }
    const opencodeSessionId = this.sessionID
    const cwd = Instance.directory
    const abort = options.abortSignal
    const modelId = this.modelId

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      async start(controller) {
        const approvalHandler = self.approvalHandler
        const state = newTranslatorState()
        const status = { finished: false }
        const finishWith = (part: LanguageModelV3StreamPart) => {
          if (status.finished) return
          status.finished = true
          for (const p of closeOpenBlocks(state)) controller.enqueue(p)
          controller.enqueue(part)
          controller.close()
        }

        controller.enqueue({ type: "stream-start", warnings: [] })

        const subprocess = await getSharedClaudeAcp().catch((err) => {
          finishWith({ type: "error", error: err })
          return null
        })
        if (!subprocess) return

        const acpSessionId = await subprocess.getOrCreateSession(opencodeSessionId, cwd).catch((err) => {
          finishWith({ type: "error", error: err })
          return null
        })
        if (!acpSessionId) return

        await setSessionModel(subprocess.agent, acpSessionId, modelId).catch((err) =>
          log.info("setSessionModel failed", { err: String(err) }),
        )

        const unsubscribe = subprocess.subscribe(
          acpSessionId,
          (notification) => {
            for (const part of notificationToStreamParts(notification, state)) controller.enqueue(part)
          },
          async (req) => {
            if (!approvalHandler) {
              log.warn("no approvalHandler attached; cancelling tool permission request", {
                tool: req.toolCall.title || req.toolCall.kind,
              })
              return { outcome: { outcome: "cancelled" } as const }
            }
            return approvalHandler(req).catch((err) => {
              log.error("approval handler error", { err })
              return { outcome: { outcome: "cancelled" } as const }
            })
          },
        )

        const onAbort = () => {
          subprocess.agent.cancel({ sessionId: acpSessionId }).catch((err) => log.error("cancel error", { err }))
        }
        abort?.addEventListener("abort", onAbort, { once: true })

        await subprocess.agent
          .prompt({ sessionId: acpSessionId, prompt: promptToContentBlocks(options.prompt) })
          .then((result) =>
            finishWith({
              type: "finish",
              finishReason: stopReasonToFinishReason(result.stopReason),
              usage: EMPTY_USAGE,
            }),
          )
          .catch((err) => {
            log.error("prompt error", { err })
            finishWith({ type: "error", error: err })
          })
          .finally(() => {
            unsubscribe()
            abort?.removeEventListener("abort", onAbort)
          })
      },
    })

    return { stream }
  }
}
