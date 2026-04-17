import { describe, expect, test } from "bun:test"
import type { SessionNotification } from "@agentclientprotocol/sdk"
import {
  closeOpenBlocks,
  newTranslatorState,
  notificationToStreamParts,
  promptToContentBlocks,
  stopReasonToFinishReason,
} from "../../src/provider/claude-acp/translate"

describe("claude-acp translate", () => {
  test("promptToContentBlocks keeps only trailing user messages as text blocks", () => {
    const blocks = promptToContentBlocks([
      { role: "system", content: "you are helpful" },
      { role: "user", content: [{ type: "text", text: "first turn" }] },
      { role: "assistant", content: [{ type: "text", text: "response" }] },
      { role: "user", content: [{ type: "text", text: "follow up" }] },
    ])
    expect(blocks).toEqual([{ type: "text", text: "follow up" }])
  })

  test("promptToContentBlocks empty-user fallback", () => {
    const blocks = promptToContentBlocks([{ role: "user", content: [] }])
    expect(blocks).toEqual([{ type: "text", text: "" }])
  })

  test("agent_message_chunk emits start+delta on first, then deltas", () => {
    const state = newTranslatorState()
    const chunk = (text: string): SessionNotification => ({
      sessionId: "s1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    })

    const first = notificationToStreamParts(chunk("Hello"), state)
    expect(first.map((p) => p.type)).toEqual(["text-start", "text-delta"])
    expect((first[1] as { delta: string }).delta).toBe("Hello")

    const second = notificationToStreamParts(chunk(" world"), state)
    expect(second.map((p) => p.type)).toEqual(["text-delta"])
  })

  test("thought chunk flushes open text block first", () => {
    const state = newTranslatorState()
    notificationToStreamParts(
      { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } },
      state,
    )
    const thought = notificationToStreamParts(
      {
        sessionId: "s",
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
      },
      state,
    )
    expect(thought.map((p) => p.type)).toEqual(["text-end", "reasoning-start", "reasoning-delta"])
  })

  test("closeOpenBlocks emits end events for any open blocks", () => {
    const state = newTranslatorState()
    state.textId = "t1"
    state.thoughtId = "r1"
    const parts = closeOpenBlocks(state)
    expect(parts.map((p) => p.type)).toEqual(["text-end", "reasoning-end"])
    expect(state.textId).toBeUndefined()
    expect(state.thoughtId).toBeUndefined()
  })

  test("tool_call notification emits input-start/delta/end + tool-call", () => {
    const state = newTranslatorState()
    const parts = notificationToStreamParts(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          title: "Read file",
          kind: "read",
          rawInput: { path: "/tmp/foo.txt" },
        },
      } as any,
      state,
    )
    expect(parts.map((p) => p.type)).toEqual(["tool-input-start", "tool-input-delta", "tool-input-end", "tool-call"])
    expect((parts[1] as { delta: string }).delta).toBe('{"path":"/tmp/foo.txt"}')
    expect(state.toolCalls.has("t1")).toBe(true)
  })

  test("tool_call_update with completed status emits tool-result", () => {
    const state = newTranslatorState()
    notificationToStreamParts(
      {
        sessionId: "s",
        update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "read", rawInput: {} },
      } as any,
      state,
    )
    const updateParts = notificationToStreamParts(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "file contents" } }],
        },
      } as any,
      state,
    )
    const result = updateParts.find((p) => p.type === "tool-result") as { result: string; isError?: boolean }
    expect(result).toBeDefined()
    expect(result.result).toBe("file contents")
    expect(result.isError).toBe(false)
    expect(state.toolCalls.has("t1")).toBe(false)
  })

  test("stopReasonToFinishReason maps known codes", () => {
    expect(stopReasonToFinishReason("end_turn")).toEqual({ unified: "stop", raw: "end_turn" })
    expect(stopReasonToFinishReason("max_tokens")).toEqual({ unified: "length", raw: "max_tokens" })
    expect(stopReasonToFinishReason("cancelled")).toEqual({ unified: "other", raw: "cancelled" })
    expect(stopReasonToFinishReason("refusal")).toEqual({ unified: "content-filter", raw: "refusal" })
  })
})
