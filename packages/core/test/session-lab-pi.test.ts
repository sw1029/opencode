import { expect, test } from "bun:test"
import { ChatCompletions } from "@opencode/ai/apis"
import { SystemPart } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Instructions } from "@opencode/core/instructions/index"
import type { SessionContext } from "@opencode/core/session/context"
import { pi } from "@opencode/core/session/lab/compaction/pi"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { DateTime, Effect } from "effect"
import { languageModel } from "../../ai/test/lib/model"

// Boundary and split cases follow Pi 58bdf0f, prepareCompaction on the active branch.
const created = DateTime.makeUnsafe(0)
const time = { created }
const session = Session.Info.make({
  id: Session.ID.make("ses_lab_pi"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created, updated: created },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(
  languageModel({ id: "pi", provider: "test", api: ChatCompletions.with({ baseURL: "https://example.invalid" }) }),
  {
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    cost: [],
    limit: { context: 128_000, output: 8_000 },
  },
)
const context = (messages: SessionMessage.Info[]): SessionContext.Loaded => ({
  session,
  messages,
  model,
  agent: { id: Agent.defaultID, info: { ...Agent.Info.default(Agent.defaultID), system: "test" } },
  initial: [],
  tools: { definitions: [], execute: () => Effect.die("No tools during compaction") },
})
const user = (text: string) => SessionMessage.User.make({ id: SessionMessage.ID.create(), type: "user", time, text })
const assistant = (content: SessionMessage.AssistantContent[], input?: number) =>
  SessionMessage.Assistant.make({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: model.ref,
    time,
    content,
    finish: "stop",
    tokens: input === undefined ? undefined : { input, output: 10, reasoning: 5, cache: { read: 3, write: 2 } },
  })
const tool = (name: string, path: string, text: string): SessionMessage.AssistantTool => ({
  type: "tool",
  id: name + path,
  name,
  time,
  state: { status: "completed", input: { path }, content: [{ type: "text", text }] },
})
const checkpoint = SessionMessage.CompactionCompleted.make({
  id: SessionMessage.ID.create(),
  type: "compaction",
  time,
  status: "completed",
  reason: "auto",
  summary: "Prior context",
  metadata: { readFiles: ["old", "z"], modifiedFiles: ["new"] },
})
const estimate = { measured: 0, estimated: 0 }
const plan = (messages: SessionMessage.Info[], previous?: SessionMessage.CompactionCompleted) => {
  const current = context(messages)
  return pi.plan({ messages, previous, reason: "manual", context: current, pressure: pi.pressure(current, estimate) })
}

test("Pi uses the strict reserved-window boundary and includes usage, local tool results and appended messages once", () => {
  const last = assistant([tool("read", "file", "12345")], 111_594)
  expect(pi.pressure(context([last]), estimate)).toMatchObject({ threshold: 111_616, tokens: 111_616, due: false })
  expect(pi.pressure(context([last, user("next")]), estimate)).toMatchObject({ tokens: 111_617, due: true })
})

test("Pi drops stale usage after a checkpoint or model change and estimates the selected prompt plus images", () => {
  const last = assistant([{ type: "text", text: "A" }], 120_000)
  expect(pi.pressure(context([last, checkpoint, user("next")]), estimate).due).toBe(false)
  const changed = SessionMessage.ModelSelected.make({
    id: SessionMessage.ID.create(),
    time,
    type: "model-switched",
    model: model.ref,
  })
  expect(pi.pressure(context([last, changed, user("next")]), estimate).tokens).toBe(3)
  const file = { data: "YQ==", mime: "image/png", source: { type: "inline" as const } }
  const pressure = pi.pressure(context([{ ...user("a"), files: [file] }]), estimate, {
    combine: Instructions.combine,
    compose: () => [SystemPart.make("hello")],
  })
  expect(pressure.tokens).toBe(1203)
})

test("Pi retains a full recent budget, excludes system history and leaves shorter sessions alone", () => {
  const old = user("old")
  const recent = user("x".repeat(80_000))
  expect(plan([old, user("short")])).toBeUndefined()
  expect(plan([recent])).toBeUndefined()
  const choice = plan([
    old,
    SessionMessage.System.make({ id: SessionMessage.ID.create(), type: "system", text: "hidden", time }),
    recent,
  ])
  expect(choice?.keepID).toBe(recent.id)
  expect(choice?.requests).toHaveLength(1)
  const request = choice!.requests[0]
  expect(request.messages.map((item) => item.role)).toEqual(["user"])
  expect(request.system).toContain("structured summary")
  const text = JSON.stringify(request.messages)
  expect(text).toContain("[User]: old")
  expect(text).toContain("## Critical Context")
  expect(text).not.toContain("hidden")
  expect(text).not.toContain("xxxx")
})

test("Pi separates the unfinished turn from prior history and combines both summaries in order", () => {
  const kept = assistant([{ type: "text", text: "x".repeat(80_000) }])
  const choice = plan([user("first"), user("active"), kept], checkpoint)!
  expect(choice.keepID).toBe(kept.id)
  expect(choice.requests).toHaveLength(2)
  const history = JSON.stringify(choice.requests[0].messages)
  const turn = JSON.stringify(choice.requests[1].messages)
  expect(history).toContain("<previous-summary>")
  expect(history).toContain("Prior context")
  expect(history).toContain("[User]: first")
  expect(history).not.toContain("active")
  expect(turn).toContain("# Conversation")
  expect(turn).toContain("## Original Request")
  expect(turn).toContain("[User]: active")
  expect(turn).not.toContain("Prior context")
  expect(choice.finish(["A", "B"]).text).toStartWith("A\n\n---\n\n**Turn Context (split turn):**\n\nB")
})

test("Pi reuses the prior summary when only the start of one turn needs summarizing", () => {
  const kept = assistant([{ type: "text", text: "x".repeat(80_000) }])
  const choice = plan([user("active"), kept], checkpoint)!
  expect(choice.requests).toHaveLength(1)
  expect(JSON.stringify(choice.requests)).toContain("## Progress So Far")
  expect(choice.finish(["B"]).text).toStartWith("Prior context\n\n---\n\n**Turn Context (split turn):**\n\nB")
})

test("Pi truncates tool results at a Unicode boundary, omits reasoning and merges file sets from older summaries", () => {
  const files = assistant([
    { type: "reasoning", text: "hidden reasoning" },
    tool("read", "b", "a".repeat(1999) + "😀suffix"),
    tool("write", "old", "ok"),
    tool("edit", "a", "ok"),
    tool("read", "new", "ok"),
  ])
  const choice = plan([user("task"), files, user("x".repeat(80_000))], checkpoint)!
  const serialized = JSON.stringify(choice.requests)
  expect(serialized).toContain("read(path=")
  expect(serialized).toContain("7 more characters truncated")
  expect(serialized).not.toContain("suffix")
  expect(serialized).not.toContain("hidden reasoning")
  expect(serialized).not.toContain("\\ud83d")
  const result = choice.finish(["updated"])
  expect(result.metadata).toMatchObject({ readFiles: ["b", "z"], modifiedFiles: ["a", "new", "old"] })
  expect(result.text).toBe(
    "updated\n\n<read-files>\nb\nz\n</read-files>\n\n<modified-files>\na\nnew\nold\n</modified-files>",
  )
})

test("Pi never starts the retained sequence at an isolated tool result", () => {
  const call = assistant([tool("read", "big", "x".repeat(80_000))])
  const next = user("next")
  const choice = plan([user("task"), call, next])!
  expect(choice.keepID).toBe(next.id)
  expect(choice.finish(["updated"]).metadata).toMatchObject({ readFiles: ["big"], toolBoundary: true })
  const finalCall = plan([user("task"), call])!
  expect(finalCall.keepID).toBe(call.id)
  expect(JSON.stringify(finalCall.requests)).not.toContain("big")
})

test("Pi tracks Code Mode file paths without serializing private tool metadata", () => {
  const execute: SessionMessage.AssistantTool = {
    type: "tool",
    id: "nested",
    name: "execute",
    time,
    state: {
      status: "completed",
      input: { code: "run()" },
      content: [{ type: "text", text: "done" }],
      metadata: {
        toolCalls: [
          { tool: "read", input: { path: "a" } },
          { tool: "edit", input: { path: "a", newString: "metadata only" } },
          { tool: "read", input: { path: "b" } },
        ],
      },
    },
  }
  const choice = plan([user("task"), assistant([execute]), user("x".repeat(80_000))])!
  expect(choice.finish(["summary"]).metadata).toMatchObject({ readFiles: ["b"], modifiedFiles: ["a"] })
  expect(JSON.stringify(choice.requests)).not.toContain("metadata only")
})
