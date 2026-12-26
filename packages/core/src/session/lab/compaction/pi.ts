/*
 * Pi compaction policy and summary templates adapted from earendil-works/pi
 * 58bdf0f7f0a31a2866e592a663c3410449fdbebe, packages/coding-agent/src/core/compaction.
 *
 * MIT License
 *
 * Copyright (c) 2026 Earendil Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { Message, type ToolResultPart } from "@opencode/ai/effect"
import { TokenUsage } from "@opencode/schema/token-usage"
import { isRecord } from "@opencode/util/record"
import { TextBoundary } from "@opencode/util/text-boundary"
import type { SessionContext } from "../../context.js"
import type { SessionMessage } from "../../message.js"
import { SessionModelRequest } from "../../model-request.js"
import { SessionRecentText } from "../../recent-text.js"
import { adapter, type Policy, retainedStart } from "./adapter.js"

const RESERVE = 16_384
const KEEP = 20_000
const RESULT_LIMIT = 2_000

const SYSTEM = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`

const INITIAL = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`

const UPDATE = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`

const PREFIX = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`

function output(result: ToolResultPart["result"]) {
  if (result.type === "content") return result.value.map((part) => (part.type === "text" ? part.text : "")).join("")
  return typeof result.value === "string" ? result.value : (JSON.stringify(result.value) ?? "")
}

// Pi prices each projected message separately. Reasoning affects pressure, but is never serialized into the summary.
function tokens(message: Message) {
  let chars = 0
  for (const part of message.content) {
    if (part.type === "text" || part.type === "reasoning") chars += part.text.length
    if (part.type === "media" && part.media.kind === "image") chars += 4_800
    if (part.type === "tool-call") chars += part.name.length + JSON.stringify(part.input ?? {}).length
    if (part.type === "tool-result") {
      chars += output(part.result).length
      if (part.result.type === "content")
        chars +=
          part.result.value.filter((item) => item.type === "file" && item.mime.startsWith("image/")).length * 4_800
    }
  }
  return Math.ceil(chars / 4)
}

function usage(context: SessionContext.Loaded) {
  const index = context.messages.findLastIndex(
    (entry) =>
      (entry.type === "compaction" && entry.status === "completed") ||
      entry.type === "model-switched" ||
      (entry.type === "assistant" &&
        !entry.error &&
        entry.finish !== "error" &&
        entry.tokens &&
        TokenUsage.total(entry.tokens) > 0),
  )
  const entry = context.messages[index]
  if (
    entry?.type !== "assistant" ||
    !entry.tokens ||
    entry.model.providerID !== context.model.ref.providerID ||
    entry.model.id !== context.model.ref.id ||
    entry.model.variant !== context.model.ref.variant
  )
    return

  // OpenCode bundles local tool results with the preceding assistant. They arrived after the usage reading.
  const tail = SessionModelRequest.replay({ ...context, messages: context.messages.slice(index) }).messages
  return tail.reduce(
    (total, message) => (message.role === "assistant" && message.id === entry.id ? total : total + tokens(message)),
    TokenUsage.total(entry.tokens),
  )
}

const pressure: Policy["pressure"] = (context, _estimate, prompt) => {
  const window = context.model.limit.context
  const threshold = window - RESERVE
  const measured = usage(context)
  if (measured !== undefined) return { tokens: measured, threshold, due: window > 0 && measured > threshold }

  const transcript = SessionModelRequest.baseTranscript(
    { ...context, agent: context.agent.info, kind: "primary" },
    prompt,
  )
  const system = transcript.system.reduce((sum, part) => sum + part.text.length, 0)
  const tools = context.tools.definitions.length ? JSON.stringify(context.tools.definitions).length : 0
  const total = transcript.messages.reduce((sum, message) => sum + tokens(message), Math.ceil((system + tools) / 4))
  return { tokens: total, threshold, due: window > 0 && total > threshold }
}

type Row = { source: SessionMessage.Info; message: Message }

function cut(rows: Row[]) {
  let kept = 0
  let start = -1
  for (let i = rows.length - 1; i >= 0; i--) {
    const message = rows[i].message
    if (message.role === "user" || message.role === "assistant") start = i
    kept += tokens(message)
    if (kept < KEEP) continue
    // A result can't start the retained range. Prefer the next eligible entry. If there is no next
    // entry, keep the entire final call with its result, as Pi's last-cut-point fallback does.
    return {
      start:
        start >= 0
          ? start
          : rows.findLastIndex((row) => row.message.role === "assistant" || row.message.role === "user"),
      toolBoundary: message.role === "tool",
    }
  }
}

function truncate(text: string) {
  if (text.length <= RESULT_LIMIT) return text
  return `${TextBoundary.head(text, RESULT_LIMIT)}\n\n[... ${text.length - RESULT_LIMIT} more characters truncated]`
}

function serialize(rows: Row[]) {
  const lines: string[] = []
  for (const { message } of rows) {
    const texts = message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
    if (message.role === "user" && texts.join("")) lines.push(`[User]: ${texts.join("")}`)
    if (message.role === "assistant") {
      if (texts.length) lines.push(`[Assistant]: ${texts.join("\n")}`)
      const calls = message.content
        .filter((part) => part.type === "tool-call")
        .map((part) => {
          const args = isRecord(part.input)
            ? Object.entries(part.input)
                .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
                .join(", ")
            : JSON.stringify(part.input)
          return `${part.name}(${args})`
        })
      if (calls.length) lines.push(`[Assistant tool calls]: ${calls.join("; ")}`)
    }
    for (const part of message.content) {
      if (part.type !== "tool-result") continue
      const text = output(part.result)
      if (text) lines.push(`[Tool result]: ${truncate(text)}`)
    }
  }
  return lines.join("\n\n")
}

function paths(value: unknown) {
  return new Set<string>(Array.isArray(value) ? value.filter((item) => typeof item === "string") : [])
}

function files(rows: Row[], previous?: SessionMessage.CompactionCompleted) {
  const read = paths(previous?.metadata?.readFiles)
  const modified = paths(previous?.metadata?.modifiedFiles)
  const add = (name: unknown, input: unknown) => {
    if (!isRecord(input)) return
    const path = input.path ?? input.filePath
    if (!path || typeof path !== "string") return
    if (name === "read") read.add(path)
    if (name === "edit" || name === "write") modified.add(path)
  }
  for (const { source, message } of rows) {
    if (message.role !== "assistant" || source.type !== "assistant") continue
    for (const tool of SessionRecentText.replayableContent(source)) {
      if (tool.type !== "tool" || tool.state.status !== "completed") continue
      add(tool.name, tool.state.input)
      if (tool.name !== "execute") continue
      // Code Mode can finish even if individual calls failed or were interrupted.
      const nested = tool.state.metadata?.toolCalls
      if (!Array.isArray(nested)) continue
      for (const call of nested) if (isRecord(call) && call.status === "completed") add(call.tool, call.input)
    }
  }
  return { readFiles: [...read].filter((path) => !modified.has(path)).sort(), modifiedFiles: [...modified].sort() }
}

function request(text: string) {
  return { system: SYSTEM, messages: [Message.user(text)] }
}

const plan: Policy["plan"] = (input) => {
  const rows = input.messages.flatMap((entry) =>
    SessionModelRequest.replay({ ...input.context, messages: [entry] })
      .messages.filter((message) => message.role !== "system")
      .map((message) => ({ source: entry, message })),
  )
  const boundary = cut(rows)
  if (!boundary) return
  const start = retainedStart(input, boundary.start, (id) => rows.findIndex((row) => row.source.id === id))
  if (start <= 0) return

  const removed = rows.slice(0, start)
  const turn =
    rows[start].message.role === "assistant" ? removed.findLastIndex((row) => row.message.role === "user") : -1
  const history = turn < 0 ? removed : removed.slice(0, turn)
  const previous = input.previous?.summary
  const requests = []
  if (history.length) {
    const instructions = previous ? `<previous-summary>\n${previous}\n</previous-summary>\n\n${UPDATE}` : INITIAL
    requests.push(request(`<conversation>\n${serialize(history)}\n</conversation>\n\n${instructions}`))
  }
  if (turn >= 0)
    requests.push(request(`# Conversation\n${serialize(removed.slice(turn))}\n\n# Instructions\n${PREFIX}`))

  const details = files(removed, input.previous)
  const tags = [
    details.readFiles.length ? `<read-files>\n${details.readFiles.join("\n")}\n</read-files>` : "",
    details.modifiedFiles.length ? `<modified-files>\n${details.modifiedFiles.join("\n")}\n</modified-files>` : "",
  ].filter(Boolean)
  return {
    keepID: rows[start].source.id,
    requests,
    finish(summaries) {
      const text = history.length ? summaries[0] : (previous ?? "No prior history.")
      const prefix = turn < 0 ? "" : `\n\n---\n\n**Turn Context (split turn):**\n\n${summaries.at(-1)}`
      return {
        text: [text + prefix, ...tags].join("\n\n"),
        metadata: { ...details, splitTurn: turn >= 0, toolBoundary: boundary.toolBoundary },
      }
    },
  }
}

export const pi: Policy = { name: "pi", pressure, plan }
export default adapter(pi)
