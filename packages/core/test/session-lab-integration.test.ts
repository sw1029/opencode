import { expect } from "bun:test"
import { ChatCompletions } from "@opencode/ai/apis"
import { StreamEvent, type LLMRequest } from "@opencode/ai/effect"
import { TestAI } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { EventTable } from "@opencode/core/event/sql"
import { Flag } from "@opencode/core/flag"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import type { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { asc, eq } from "drizzle-orm"
import { DateTime, Deferred, Effect, Fiber, Schema, type Scope, Stream } from "effect"
import { languageModel } from "../../ai/test/lib/model"
import { withEnv } from "./fixture/env"
import { it } from "./lib/effect"

const model = SessionRunnerModel.resolved(
  languageModel({
    id: "lab",
    provider: "test",
    api: ChatCompletions.with({ baseURL: "https://example.invalid", metadataKey: "openai" }),
  }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 128_000, output: 8_000 },
  },
)

const user = (text: string) =>
  SessionMessage.User.make({
    type: "user",
    id: SessionMessage.ID.create(),
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })
const answer = (text: string, input: number) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    type: "assistant",
    id: SessionMessage.ID.create(),
    agent: Agent.defaultID,
    model: model.ref,
    finish: "stop",
    tokens: { input, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    content: [{ type: "text", text }],
    time: { created: 0, completed: 1 },
  })
function history(tokens = 115_000) {
  return Array.from({ length: 24 }, (_, i) => [
    user("task-" + i),
    answer("report-" + i + " " + "x".repeat(8_000), i === 23 ? tokens : (i + 1) * 2_000),
  ]).flat()
}

const setup = Effect.fnUntraced(function* (messages: SessionMessage.Info[]) {
  const { db } = yield* Database.Service
  const id = Session.ID.create()
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({ id, project_id: Project.ID.global, slug: id, title: id, directory: "/project", version: "test" })
    .run()
    .pipe(Effect.orDie)
  const store = yield* SessionStore.Service
  const session = yield* store.get(id)
  if (!session) return yield* Effect.die("no session")
  const persist = Effect.fnUntraced(function* (batch: SessionMessage.Info[]) {
    const last = Math.max(
      yield* busSequence(),
      ...(yield* db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, id))
        .all()
        .pipe(Effect.orDie)).map((row) => row.seq),
    )
    yield* db
      .insert(SessionMessageTable)
      .values(
        batch.map((message, index) => {
          const { id: key, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return { id: SessionMessage.ID.make(key), session_id: id, type, seq: last + index + 1, time_created: 0, data }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, id, last + batch.length)
  })
  const busSequence = () =>
    db
      .select({ seq: EventTable.seq })
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, id))
      .all()
      .pipe(
        Effect.orDie,
        Effect.map((rows) => Math.max(0, ...rows.map((row) => row.seq))),
      )
  yield* persist(messages)
  const context: SessionContext.Loaded = {
    session,
    model,
    messages,
    agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
    initial: ["core/date", "core/instructions", "core/environment"].map((key) => ({
      key: Instructions.Key.make(key),
      text: key,
    })),
    tools: { definitions: [], execute: () => Effect.die("unexpected tool") },
  }
  const bus = yield* Bus.Service
  const compact = yield* SessionCompaction.Service
  const builder = yield* SessionModelRequest.Service
  const manual = Effect.fnUntraced(function* (loaded = context) {
    const inputID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: id, reason: "manual", inputID })
    return yield* compact.compact({ reason: "manual", inputID, context: loaded })
  })
  const events = db
    .select({ type: EventTable.type })
    .from(EventTable)
    .where(eq(EventTable.aggregate_id, id))
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.type.split(".").at(-2))),
    )
  return { context, builder, compact, manual, persist, events, reload: store.context(id) }
})

type Fixture = Effect.Success<ReturnType<typeof setup>>
type Controls = {
  calls: LLMRequest[]
  before: Effect.Effect<void>
  after?: Effect.Effect<void>
  reply: string
  finish: "stop" | "length"
}
function run(
  prompt: string,
  compression: string,
  messages: SessionMessage.Info[],
  body: (fixture: Fixture, controls: Controls) => Effect.Effect<void, unknown, PluginHooks.Service | Scope.Scope>,
) {
  const controls: Controls = { calls: [], before: Effect.void, reply: "## Objective\n- test handoff", finish: "stop" }
  const client = TestAI.layer({
    stream: (request: LLMRequest) => {
      controls.calls.push(request)
      return Stream.fromEffect(controls.before).pipe(
        Stream.drain,
        Stream.concat(
          Stream.make(
            StreamEvent.textDelta({ id: "summary", text: controls.reply }),
            StreamEvent.finish({
              reason: controls.finish,
              usage: { inputTokens: 12, nonCachedInputTokens: 12, outputTokens: 5 },
            }),
          ),
        ),
        Stream.concat(Stream.fromEffect(controls.after ?? Effect.void).pipe(Stream.drain)),
      )
    },
    generate: () => Effect.die("unused"),
  })
  const layer = AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      aiClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ],
  )
  const keys = [
    prompt === "original" ? "-lab_prompt" : "lab_prompt",
    compression === "original" ? "-lab_compaction" : "lab_compaction",
  ]
  return withEnv({ HARNESSLAB_PROMPT: prompt, HARNESSLAB_COMPACTION: compression }, () =>
    setup(messages).pipe(
      Effect.flatMap((fixture) => body(fixture, controls)),
      Effect.provide(layer),
      Effect.provideService(Flag.Overrides, keys.join(",")),
    ),
  )
}

for (const prompt of ["original", "hermes", "pi"]) {
  for (const compaction of ["original", "hermes", "pi"]) {
    it.effect(`policy matrix ${prompt}/${compaction}: real loader, request, ledger and replay`, () =>
      run(prompt, compaction, history(), ({ context, builder, compact, events, reload }, { calls }) =>
        Effect.gen(function* () {
          const input = { ...context, agent: context.agent.info, kind: "primary" as const }
          const transcript = SessionModelRequest.baseTranscript(input, builder.prompt)
          const standard = SessionModelRequest.baseTranscript(input)
          const prepared = yield* builder.primary({ ...context, agent: context.agent.id, ...transcript })
          expect(prepared.request.messages).toEqual(standard.messages)
          const text = prepared.request.system.map((p) => p.text).join("\n")
          if (prompt === "original") expect(prepared.request.system).toEqual(standard.system)
          if (prompt === "pi") expect(text).toContain("<project_context>")
          if (prompt === "hermes") expect(text.indexOf("core/instructions")).toBeLessThan(text.indexOf("core/date"))
          expect(compact.estimatePrompt(context)).toEqual(SessionCompaction.estimatePrompt(context, builder.prompt))
          expect(yield* compact.compact({ reason: "auto", context })).toEqual({ status: "completed" })
          const count = compaction === "pi" ? 2 : 1
          expect(calls).toHaveLength(count)
          if (compaction === "original") expect(calls[0].system).toEqual(standard.system)
          else {
            expect(calls[0].tools).toHaveLength(0)
            expect(calls[0].system.map((p) => p.text).join(" ")).toContain(
              compaction === "pi" ? "context summarization" : "handoff",
            )
          }
          expect(yield* events).toEqual(["started", ...Array(count).fill("recorded"), "ended"])
          const after = yield* reload
          expect(after).toHaveLength(1)
          expect(after[0]).toMatchObject({
            type: "compaction",
            status: "completed",
            tokens: { input: 12 * count, output: 5 * count },
          })
          const request = SessionModelRequest.baseTranscript({ ...input, messages: after }, builder.prompt)
          expect(request.messages).toHaveLength(1)
          const body = JSON.stringify(request.messages)
          expect(body).toContain("test handoff")
          expect(body).toContain("report-23")
          expect(yield* compact.compact({ reason: "auto", context: { ...context, messages: after } })).toEqual({
            status: "skipped",
          })
          expect(calls).toHaveLength(count)
        }),
      ),
    )
  }
}

for (const name of ["hermes", "pi"]) {
  it.effect(`${name} manual compaction advances across previous keepID without duplicate tails`, () =>
    run("original", name, history(), ({ context, manual, reload, persist, events }, { calls }) =>
      Effect.gen(function* () {
        expect(yield* manual()).toEqual({ status: "completed" })
        const first = yield* reload
        const extra = history().map((m) => (m.type === "user" ? { ...m, text: "new-" + m.text } : m))
        yield* persist(extra)
        const next = yield* reload
        expect(next).toHaveLength(extra.length + 1)
        expect(yield* manual({ ...context, messages: next })).toEqual({ status: "completed" })
        const count = name === "pi" ? 2 : 1
        expect(calls).toHaveLength(count * 2)
        expect(JSON.stringify(calls[count].messages)).toContain("test handoff")
        expect(JSON.stringify(calls[count].messages)).toContain("report-23")
        expect(JSON.stringify(calls[count].messages)).not.toContain("conversation-checkpoint")
        const last = yield* reload
        expect(last).toHaveLength(1)
        expect(last[0].id).not.toBe(first[0].id)
        const cycle = ["started", ...Array(count).fill("recorded"), "ended"]
        expect(yield* events).toEqual([...cycle, ...cycle])
      }),
    ),
  )

  it.effect(`${name} respects auto=false and overflow leaves a failed summary out of replay`, () =>
    run("original", name, history(), ({ compact, context, reload, events }, controls) =>
      Effect.gen(function* () {
        yield* compact.transform((editor) => editor.configure({ auto: false }))
        expect(yield* compact.compact({ reason: "overflow", context })).toEqual({ status: "skipped" })
        expect(yield* compact.compact({ reason: "auto", context })).toEqual({ status: "skipped" })
        yield* compact.precompute(Effect.die("must stay lazy"))
        expect(yield* events).toEqual([])
        yield* compact.transform((editor) => editor.configure({ auto: true }))
        controls.finish = "length"
        expect((yield* compact.compact({ reason: "overflow", context })).status).toBe("failed")
        expect(yield* events).toEqual(["started", "recorded", "failed"])
        const after = yield* reload
        expect(after[0].id).toEqual(context.messages[0].id)
        expect(after.at(-1)).toMatchObject({ type: "compaction", status: "failed" })
      }),
    ),
  )
}

it.effect("Pi records both split summaries once and never schedules background work", () =>
  run(
    "original",
    "pi",
    [user("older ".repeat(200)), user("work"), answer("s".repeat(80_000), 114_000)],
    ({ compact, manual, reload, events }, { calls }) =>
      Effect.gen(function* () {
        yield* compact.precompute(Effect.die("must stay lazy"))
        expect(yield* manual()).toEqual({ status: "completed" })
        expect(calls).toHaveLength(2)
        expect((yield* reload)[0]).toMatchObject({ metadata: { splitTurn: true }, tokens: { input: 24, output: 10 } })
        expect(yield* events).toEqual(["started", "recorded", "recorded", "ended"])
      }),
  ),
)

it.effect("Hermes adopts the prepared boundary and preserves appended messages without rebilling", () =>
  run("original", "hermes", history(82_000), ({ context, compact, persist, reload, events }, controls) =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      controls.before = Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(release)))
      yield* compact.precompute(Effect.succeed(context))
      yield* Deferred.await(ready)
      const extra = [user("newest task"), answer("last answer", 96_000)]
      yield* persist(extra)
      const fiber = yield* compact
        .compact({ reason: "auto", context: { ...context, messages: [...context.messages, ...extra] } })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(fiber)).toEqual({ status: "completed" })
      expect(controls.calls).toHaveLength(1)
      expect((yield* reload)[0].metadata?.recent).toContain("newest task")
      expect((yield* events).filter((name) => name === "recorded")).toHaveLength(1)
    }),
  ),
)

for (const name of ["pi", "hermes"]) {
  it.effect(`${name} retains the tail when hooks supply all summary parts`, () =>
    run("original", name, history(), ({ manual, reload, events }, controls) =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        let parts = 0
        yield* hooks.register("session", "compaction", (event) =>
          Effect.sync(() => {
            event.result = { summary: "custom " + ++parts, metadata: { source: "test" } }
          }),
        )
        expect(yield* manual()).toEqual({ status: "completed" })
        expect(controls.calls).toHaveLength(0)
        expect(yield* events).toEqual(["started", "ended"])
        const [entry] = yield* reload
        if (entry.type !== "compaction" || entry.status !== "completed") throw new Error("Missing checkpoint")
        expect(entry.summary).toContain("custom 1")
        if (name === "pi") expect(entry.summary).toContain("custom 2")
        expect(entry.metadata?.recent).toContain("report-23")
        expect(entry.metadata?.source).toBe("test")
      }),
    ),
  )
}

it.effect("A summary larger than the history cannot become a checkpoint", () =>
  run("original", "hermes", history(), ({ manual, reload, context }, controls) =>
    Effect.gen(function* () {
      controls.reply = "z".repeat(220_000)
      expect((yield* manual()).status).toBe("failed")
      expect((yield* reload)[0].id).toBe(context.messages[0].id)
    }),
  ),
)

it.effect("Hermes discards an older summary on overflow and accounts for both requests", () =>
  run("original", "hermes", history(82_000), ({ context, compact, events }, controls) =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      controls.after = Deferred.succeed(ready, undefined).pipe(Effect.asVoid)
      yield* compact.precompute(Effect.succeed(context))
      yield* Deferred.await(ready)
      expect(yield* compact.compact({ reason: "overflow", context })).toEqual({ status: "completed" })
      expect(controls.calls).toHaveLength(2)
      expect((yield* events).filter((kind) => kind === "recorded")).toHaveLength(2)
    }),
  ),
)

it.effect("Interrupted automatic compaction settles the pending checkpoint and leaves history available", () =>
  run("original", "pi", history(), ({ context, compact, events, reload }, controls) =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      controls.before = Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))
      const work = yield* compact
        .compact({ reason: "auto", context })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(ready)
      yield* Fiber.interrupt(work)
      expect(yield* events).toEqual(["started", "failed"])
      expect((yield* reload)[0].id).toBe(context.messages[0].id)
    }),
  ),
)

it.effect("A failing hook cannot leave a running automatic checkpoint", () =>
  run("original", "pi", history(), ({ context, compact, events, reload }) =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "compaction", () => Effect.die("test exception"))
      expect((yield* compact.compact({ reason: "auto", context })).status).toBe("failed")
      expect(yield* events).toEqual(["started", "failed"])
      expect((yield* reload).at(-1)).toMatchObject({ type: "compaction", status: "failed" })
    }),
  ),
)
