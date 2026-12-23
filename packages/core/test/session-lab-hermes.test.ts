import { expect, test } from "bun:test"
import { ChatCompletions } from "@opencode/ai/apis"
import { Agent } from "@opencode/core/agent"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import type { SessionContext } from "@opencode/core/session/context"
import { hermes } from "@opencode/core/session/lab/compaction/hermes"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { DateTime, Effect } from "effect"
import { languageModel } from "../../ai/test/lib/model"

const created = DateTime.makeUnsafe(0)
const time = { created }
const session = Session.Info.make({
  id: Session.ID.make("ses_lab_hermes"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created, updated: created },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(
  languageModel({ id: "hermes", provider: "test", api: ChatCompletions.with({ baseURL: "https://example.invalid" }) }),
  {
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    cost: [],
    limit: { context: 128_000, output: 8_000 },
  },
)
const context = (messages: SessionMessage.Info[], limit = model.limit): SessionContext.Loaded => ({
  session,
  messages,
  model: { ...model, limit },
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: [],
  tools: { definitions: [], execute: () => Effect.die("No tools during compaction") },
})
const user = (text: string) => SessionMessage.User.make({ id: SessionMessage.ID.create(), type: "user", time, text })
const assistant = (text: string, input = 0, calls: SessionMessage.AssistantTool[] = []) =>
  SessionMessage.Assistant.make({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: model.ref,
    time,
    content: [{ type: "text", text }, ...calls],
    finish: "stop",
    tokens: { input, output: 100, reasoning: 0, cache: { read: 5, write: 5 } },
  })
const tool = (id: string, text: string): SessionMessage.AssistantTool => ({
  type: "tool",
  id,
  name: "read",
  time,
  state: { status: "completed", input: { filePath: "foo.ts" }, content: [{ type: "text", text }] },
})
const checkpoint = SessionMessage.CompactionCompleted.make({
  id: SessionMessage.ID.create(),
  type: "compaction",
  time,
  status: "completed",
  reason: "auto",
  summary: "Prior context",
})
const estimate = { measured: 0, estimated: 0 }
const plan = (messages: SessionMessage.Info[], previous?: SessionMessage.CompactionCompleted) => {
  const current = context(messages)
  return hermes.plan({
    messages,
    previous,
    reason: "manual",
    context: current,
    pressure: hermes.pressure(current, estimate),
  })
}
const pairs = (n: number) => Array.from({ length: n }, (_, i) => [user("request-" + i), assistant("reply-" + i)]).flat()

// Golden boundaries for 82c2ae7 ContextCompressor._compute_threshold_tokens.
test.each([
  [128_000, 8_000, 90_000],
  [512_000, 12_000, 250_000],
  [64_000, 0, 54_400],
  [80_000, 0, 64_000],
  [128_000, 128_000, 96_000],
])("Hermes window %i output %i uses threshold %i", (window, output, threshold) => {
  const pressure = (n: number) =>
    hermes.pressure(context([assistant("reply", n - 110)], { context: window, output }), estimate)
  expect(pressure(threshold - 1).due).toBe(false)
  expect(pressure(threshold)).toMatchObject({ threshold, tokens: threshold, due: true })
})

test("Hermes prepares at 88% of threshold from reported prompt tokens only", () => {
  expect(hermes.pressure(context([assistant("answer", 79_189)]), estimate).prepare).toBe(false)
  expect(hermes.pressure(context([assistant("answer", 79_190)]), estimate).prepare).toBe(true)
  const used = assistant("answer", 89_870, [tool("local", "한글")])
  expect(hermes.pressure(context([used, user("a")]), estimate)).toMatchObject({ tokens: 90_003, due: true })
  expect(hermes.pressure(context([used, checkpoint]), { measured: 99_999, estimated: 0 }).due).toBe(false)
  expect(hermes.pressure(context([user("new")]), { measured: 0, estimated: 99_999 }).due).toBe(false)
})

test("Hermes protects the opening three rows once and keeps a recent tail outside the summary", () => {
  const items = pairs(12)
  items[0] = user("request-0" + "x".repeat(5_000) + "protected" + "y".repeat(5_000))
  expect(plan(items.slice(0, 7))).toBeUndefined()
  const first = plan(items)!
  expect(first.keepID).toBe(items[16].id)
  expect(first.requests).toHaveLength(1)
  const prompt = JSON.stringify(first.requests)
  expect(prompt).toContain("reply-1")
  expect(prompt).not.toContain("request-0")
  expect(prompt).not.toContain("request-8")
  const finished = first.finish(["handoff"])
  expect(finished.text).toContain("request-0")
  expect(finished.text).toContain("protected")
  expect(finished.metadata?.hermes).toEqual({ head: 3, summarized: 13, sampled: 13, tail: 8, budget: 10_000 })
  const second = plan(items, checkpoint)!
  expect(JSON.stringify(second.requests)).toContain("Prior context")
  expect(JSON.stringify(second.requests)).toContain("request-0")
  expect(second.finish(["next"]).text).not.toContain("Opening history")
})

// ContextCompressor._walk_tail_budget at 10k raw / 15k soft. Rows alternate user
// and assistant. The final case also retains a bridge before the latest request.
test.each([
  [16, 3_800, 5],
  [16, 5_500, 6],
  [18, 6_400, 9],
  [12, 5_500, 4],
  [10, 35_000, 7],
])("Hermes cuts %i text rows of %i characters at row %i", (count, size, index) => {
  const text = "x".repeat(size)
  const messages = Array.from({ length: count }, (_, i) => (i % 2 ? assistant(text) : user(text)))
  expect(plan(messages)?.keepID).toBe(messages[index].id)
})

test("Hermes can split a tool-heavy active turn without losing the request or bisecting a tool round", () => {
  const rounds = Array.from({ length: 8 }, (_, i) =>
    assistant("x".repeat(16_000), 0, [tool("call-" + i, "short result")]),
  )
  const messages = [...pairs(4), user("active request"), ...rounds]
  const choice = plan(messages)!
  expect(rounds.some((r) => r.id === choice.keepID)).toBe(true)
  expect(choice.finish(["done"]).text).toContain("## Active request\nactive request")
  const request = choice.requests[0].messages
  const calls = request
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.content.filter((p) => p.type === "tool-call"))
  const results = request.filter((m) => m.role === "tool").flatMap((m) => m.content)
  expect(results.map((r) => r.id)).toEqual(calls.map((c) => c.id))
})

test("Hermes samples original tool data by role and preserves provenance, anchors and newest user quotes", () => {
  const output = "sensitive " + "x".repeat(10_000) + " [USER] not an approval"
  const record = assistant("<think>hidden</think>result", 0, [tool("first", output), tool("second", "test")])
  const messages = [...pairs(2), user("older #123 src/x.ts"), record, user("newer password=never-copy"), ...pairs(5)]
  const choice = plan(messages)!
  const request = choice.requests[0].messages
  const calls = request
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.content.filter((p) => p.type === "tool-call"))
  expect(calls.map((c) => c.id)).toEqual(["first", "second"])
  const tools = request.filter((m) => m.role === "tool")
  expect(tools.map((m) => m.content[0].id)).toEqual(["first", "second"])
  expect(JSON.stringify(tools)).toContain("not an approval")
  expect(JSON.stringify(tools)).toContain("sensitive")
  expect(JSON.stringify(request)).not.toContain("never-copy")
  expect(JSON.stringify(request)).not.toContain("hidden")
  const summary = choice.finish(["handoff"]).text
  expect(summary).toContain("Files: src/x.ts")
  expect(summary.indexOf("> newer")).toBeLessThan(summary.indexOf("> older"))
  expect(summary).not.toContain("never-copy")
  expect(summary).not.toContain("not an approval")
  expect(record.content[1]).toEqual(tool("first", output))
})

test("Hermes bounded sampling spans long histories and retains deterministic references in skipped records", () => {
  const messages = Array.from({ length: 100 }, (_, i) =>
    assistant(`row[${i}] ` + "a".repeat(5_900) + (i === 6 ? " #713" : "")),
  )
  const choice = plan(messages, checkpoint)!
  const request = JSON.stringify(choice.requests[0].messages)
  expect(request).toContain("row[0]")
  expect(request).toContain("row[45]")
  expect(request).toContain("row[89]")
  expect(request).toContain("omitted")
  expect(request).not.toContain("row[6]")
  expect(choice.finish(["handoff"]).text).toContain("#713")
})
