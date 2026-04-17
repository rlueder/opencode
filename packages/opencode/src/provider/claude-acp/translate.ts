import type {
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3FinishReason,
} from "@ai-sdk/provider"
import type {
  ContentBlock,
  SessionNotification,
  StopReason,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk"

// Flatten the trailing user messages only. The subprocess keeps its own
// session history, so prior assistant/tool turns must not be replayed.
export function promptToContentBlocks(prompt: LanguageModelV3Prompt): ContentBlock[] {
  const blocks: ContentBlock[] = []
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (msg.role !== "user") break
    const parts = msg.content
    for (const part of parts) {
      if (part.type === "text") {
        blocks.unshift({ type: "text", text: part.text })
      } else if (part.type === "file") {
        const data = typeof part.data === "string" ? part.data : bufferToBase64(part.data)
        if (part.mediaType.startsWith("image/")) {
          blocks.unshift({ type: "image", data, mimeType: part.mediaType })
        } else {
          blocks.unshift({
            type: "resource",
            resource: {
              uri: part.filename ?? "file://attachment",
              mimeType: part.mediaType,
              blob: data,
            },
          })
        }
      }
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" })
  }
  return blocks
}

function bufferToBase64(data: Uint8Array | URL): string {
  if (data instanceof URL) return data.toString()
  return Buffer.from(data).toString("base64")
}

export function stopReasonToFinishReason(stop: StopReason): LanguageModelV3FinishReason {
  const unified: LanguageModelV3FinishReason["unified"] = (() => {
    switch (stop) {
      case "end_turn":
        return "stop"
      case "max_tokens":
        return "length"
      case "max_turn_requests":
        return "stop"
      case "refusal":
        return "content-filter"
      case "cancelled":
        return "other"
      default:
        return "other"
    }
  })()
  return { unified, raw: stop }
}

export interface TranslatorState {
  textId?: string
  thoughtId?: string
  counter: number
  toolCalls: Map<string, { toolName: string; content: ToolCallContent[] }>
}

export function newTranslatorState(): TranslatorState {
  return { counter: 0, toolCalls: new Map() }
}

export function notificationToStreamParts(
  notification: SessionNotification,
  state: TranslatorState,
): LanguageModelV3StreamPart[] {
  const update = notification.update
  const parts: LanguageModelV3StreamPart[] = []

  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const delta = contentBlockText(update.content)
      if (!delta) break
      if (state.thoughtId) {
        parts.push({ type: "reasoning-end", id: state.thoughtId })
        state.thoughtId = undefined
      }
      if (!state.textId) {
        state.textId = `text-${++state.counter}`
        parts.push({ type: "text-start", id: state.textId })
      }
      parts.push({ type: "text-delta", id: state.textId, delta })
      break
    }
    case "agent_thought_chunk": {
      const delta = contentBlockText(update.content)
      if (!delta) break
      if (state.textId) {
        parts.push({ type: "text-end", id: state.textId })
        state.textId = undefined
      }
      if (!state.thoughtId) {
        state.thoughtId = `reasoning-${++state.counter}`
        parts.push({ type: "reasoning-start", id: state.thoughtId })
      }
      parts.push({ type: "reasoning-delta", id: state.thoughtId, delta })
      break
    }
    case "tool_call": {
      flushOpenChunks(state, parts)
      const call = update as ToolCall & { sessionUpdate: "tool_call" }
      const toolName = call.title || call.kind || "tool"
      state.toolCalls.set(call.toolCallId, { toolName, content: [...(call.content ?? [])] })
      const inputJson = serializeInput(call.rawInput)
      parts.push({
        type: "tool-input-start",
        id: call.toolCallId,
        toolName,
        providerExecuted: true,
        dynamic: true,
        title: call.title,
      })
      parts.push({ type: "tool-input-delta", id: call.toolCallId, delta: inputJson })
      parts.push({ type: "tool-input-end", id: call.toolCallId })
      parts.push({
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName,
        input: inputJson,
        providerExecuted: true,
        dynamic: true,
      })
      break
    }
    case "tool_call_update": {
      const upd = update as ToolCallUpdate & { sessionUpdate: "tool_call_update" }
      const tracked = state.toolCalls.get(upd.toolCallId)
      if (!tracked) break
      if (upd.content) tracked.content = [...upd.content]
      if (upd.status === "completed" || upd.status === "failed") {
        flushOpenChunks(state, parts)
        parts.push({
          type: "tool-result",
          toolCallId: upd.toolCallId,
          toolName: tracked.toolName,
          result: contentToJson(tracked.content),
          isError: upd.status === "failed",
          dynamic: true,
        })
        state.toolCalls.delete(upd.toolCallId)
      }
      break
    }
    default:
      break
  }

  return parts
}

function flushOpenChunks(state: TranslatorState, parts: LanguageModelV3StreamPart[]) {
  if (state.textId) {
    parts.push({ type: "text-end", id: state.textId })
    state.textId = undefined
  }
  if (state.thoughtId) {
    parts.push({ type: "reasoning-end", id: state.thoughtId })
    state.thoughtId = undefined
  }
}

function serializeInput(input: unknown): string {
  if (input === undefined || input === null) return "{}"
  if (typeof input === "string") return input
  try {
    return JSON.stringify(input)
  } catch {
    return "{}"
  }
}

function contentToJson(content: ToolCallContent[] | undefined): string {
  if (!content || content.length === 0) return ""
  const parts: string[] = []
  for (const c of content) {
    if (c.type === "content") {
      const block = c.content
      if (block.type === "text") parts.push(block.text)
      else if (block.type === "resource_link") parts.push(block.uri)
    } else if (c.type === "diff") {
      parts.push(c.path + "\n" + (c.oldText ? `--- ${c.oldText}\n+++ ${c.newText}` : c.newText))
    }
  }
  return parts.join("\n")
}

export function closeOpenBlocks(state: TranslatorState): LanguageModelV3StreamPart[] {
  const parts: LanguageModelV3StreamPart[] = []
  if (state.textId) {
    parts.push({ type: "text-end", id: state.textId })
    state.textId = undefined
  }
  if (state.thoughtId) {
    parts.push({ type: "reasoning-end", id: state.thoughtId })
    state.thoughtId = undefined
  }
  return parts
}

function contentBlockText(content: ContentBlock): string {
  if (content.type === "text") return content.text
  return ""
}
