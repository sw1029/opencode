export * as SessionRecentText from "./recent-text.js"

import type { SessionMessage } from "./message.js"
import type { SessionStored } from "./stored.js"

const TOOL_OUTPUT_MAX_CHARS = 1_250

/**
 * The text of the messages a summary compaction kept verbatim. History rebuilds it from `metadata.keepID`;
 * compactions written before that reference carry the text they stored.
 */
export const kept = (message: SessionMessage.CompactionCompleted) =>
  typeof message.metadata?.recent === "string" ? message.metadata.recent : ""

// Sessions migrated from V1 never recorded time.ran, so completed calls also count as run.
const ranTool = (item: SessionMessage.AssistantTool) => item.time.ran !== undefined || item.state.status === "completed"

/** Normal replay and summary generation must agree on which parts of a failed stream actually happened. */
export const replayableContent = (message: SessionMessage.Assistant) => {
  if (!message.error && message.finish !== undefined) return message.content
  // A failed stream will retry from its last local tool result. Later hosted reads can be repeated.
  const kept =
    !message.error || message.error.type === "aborted"
      ? message.content
      : message.content.slice(
          0,
          message.content.findLastIndex((item) => item.type === "tool" && item.executed !== true && ranTool(item)) + 1,
        )
  return kept.filter(
    (item) =>
      item.type !== "tool" ||
      ranTool(item) ||
      (item.state.status === "error" && item.state.error.type.startsWith("tool.input")),
  )
}

type Entry = SessionMessage.Info | SessionStored.User

// A scheduled retry can persist an assistant before it has any output to replay.
export function endsPending(message: Entry) {
  if (message.type !== "assistant") return message.type === "idle"
  return !message.retry || replayableContent(message).length > 0
}

/** An automatic checkpoint can land between delivery and the first reply to a batch of user prompts. */
export const pendingStart = (messages: readonly Entry[]) => {
  let start = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "compaction" || endsPending(message)) break
    if (message.type === "user") start = i
  }
  return start
}

export const render = (messages: readonly Entry[], pending: number) =>
  messages
    .filter((message, index) => index < pending || message.type !== "user")
    .map(messageToText)
    .filter(Boolean)
    .join("\n\n")

/** One message as the recent, verbatim part of a summary shows it. Empty for messages that part leaves out. */
export const messageToText = (message: Entry): string => {
  switch (message.type) {
    // Earlier summaries and instruction updates are handled outside the recent part.
    case "compaction":
    case "system":
      return ""

    case "user": {
      const skills =
        message.skills?.flatMap((skill) =>
          skill.text === undefined ? [] : [`[Skill activated: ${skill.name}]\n${skill.text}`],
        ) ?? []
      const files =
        message.files?.map((file) => {
          const name = file.name ?? (file.source.type === "uri" ? file.source.uri : "inline attachment")
          return `[Attached ${file.mime}: ${name}]`
        }) ?? []
      return [...skills, `[User]: ${message.text}`, ...files].join("\n")
    }

    case "location-switched":
      return `[User]: The working directory has been changed to ${message.location.directory}.`

    case "assistant":
      return replayableContent(message)
        .flatMap((part) => {
          if (part.type === "text") return [`[Assistant]: ${part.text}`]
          // Providers return summaries of the real reasoning, and written out as text it can read like an attempt to
          // extract the model's thinking.
          if (part.type === "reasoning") return []

          const input = typeof part.state.input === "string" ? part.state.input : JSON.stringify(part.state.input)
          const call = `[Assistant tool call]: ${part.name}(${input})`
          if (part.state.status === "completed") {
            return [call, `[Tool result]: ${truncateToolOutput(serializeToolContent(part.state.content), message.id)}`]
          }
          if (part.state.status === "error") return [call, `[Tool error]: ${part.state.error.message}`]
          return [call]
        })
        .join("\n")

    case "synthetic":
      return `[Synthetic context]: ${message.text}`

    case "skill":
      return `[Skill activated: ${message.name}]\n${message.text}`

    case "shell":
      if (message.metadata?.background === true) return ""
      return `[Shell]: ${message.command}\n${truncateToolOutput(message.output?.output ?? "", message.id)}`

    default:
      return ""
  }
}

export const truncateToolOutput = (value: string, messageID: SessionMessage.ID) => {
  if (value.length <= TOOL_OUTPUT_MAX_CHARS) return value

  // Keep the final diagnostics as well as the header. At most two UTF-16 units make one code point.
  const half = TOOL_OUTPUT_MAX_CHARS / 2
  const head = Array.from(value.slice(0, TOOL_OUTPUT_MAX_CHARS)).slice(0, half).join("")
  const tail = Array.from(value.slice(-TOOL_OUTPUT_MAX_CHARS)).slice(-half).join("")
  if (head.length + tail.length >= value.length) return value
  // The full result remains available in session history, including the omitted middle.
  return `${head}\n[truncated to first and last ${half} characters, messageID=${messageID}]\n${tail}`
}

export const serializeToolContent = (content: ReadonlyArray<SessionMessage.ToolStateCompleted["content"][number]>) =>
  content
    .map((item) => {
      if (item.type === "text") return item.text
      return `[Attached ${item.mime}${item.name === undefined ? "" : `: ${item.name}`}]`
    })
    .join("\n")
