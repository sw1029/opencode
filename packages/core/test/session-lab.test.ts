import { expect } from "bun:test"
import { ChatCompletions } from "@opencode/ai/apis"
import { ai, StreamEvent, Usage } from "@opencode/ai/effect"
import { SessionLab } from "@opencode/core/session/lab"
import { SessionLabPolicy } from "@opencode/core/session/lab-policy"
import { Effect, Stream } from "effect"
import { languageModel } from "../../ai/test/lib/model"
import { withEnv } from "./fixture/env"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const request = ai.request({
  model: languageModel({ id: "test", provider: "lab", api: ChatCompletions }),
  system: "private instructions",
  prompt: "private prompt",
  http: { headers: { Authorization: "private credential" } },
})

it.effect("original needs no module and an invalid selection never silently becomes a control", () =>
  Effect.gen(function* () {
    const flag = { enabled: true, source: "env" } as const
    const original: SessionLabPolicy.Prompt = {
      combine: () => {
        throw new Error("Unexpected combination")
      },
      compose: () => {
        throw new Error("Unexpected composition")
      },
    }
    const bind = (name: string) => withEnv({ HARNESSLAB_PROMPT: name }, () => SessionLabPolicy.prompt(flag, original))
    const control = yield* bind("original")
    expect(control.strategy).toBe(original)
    expect(control.info.implementation).toBe("original")
    expect((yield* Effect.exit(bind("../invalid")))._tag).toBe("Failure")
    expect((yield* Effect.exit(bind("unknown")))._tag).toBe("Failure")
    expect(
      (yield* Effect.exit(
        bind("invalid").pipe(Effect.provideService(SessionLabPolicy.Load, async () => ({ default: () => ({}) }))),
      ))._tag,
    ).toBe("Failure")
  }).pipe(
    Effect.provideService(SessionLabPolicy.Load, async () => {
      throw new Error("No such module")
    }),
  ),
)

it.effect("unmeasured operations return the original stream and effect", () =>
  withEnv({ HARNESSLAB_TRACE: undefined }, () =>
    Effect.sync(() => {
      const source = Stream.make(StreamEvent.textDelta({ id: "a", text: "a" }))
      const action = Effect.succeed({ usage: new Usage({ inputTokens: 2 }) })
      expect(source.pipe(SessionLab.stream("ses", "primary", request, []))).toBe(source)
      expect(action.pipe(SessionLab.response("ses", "generate", request, []))).toBe(action)
    }),
  ),
)

it.effect("measures each attempt once, separates reported and context tokens, and omits sensitive payloads", () =>
  Effect.gen(function* () {
    const trace = (yield* tmpdirScoped()).path + "/events.jsonl"
    const usage = new Usage({
      inputTokens: 24,
      nonCachedInputTokens: 4,
      cacheReadInputTokens: 20,
      contextTokens: 12,
      outputTokens: 5,
      reasoningTokens: 2,
      cost: { source: "provider", usd: 0 },
      native: { test: { private: "private provider data" } },
    })
    yield* withEnv({ HARNESSLAB_TRACE: trace }, () =>
      Effect.gen(function* () {
        const events = [
          StreamEvent.reasoningStart({ id: "r" }),
          StreamEvent.textDelta({ id: "a", text: "private response" }),
          StreamEvent.finish({ reason: "stop", usage }),
        ]
        const output = yield* Stream.fromIterable(events).pipe(
          SessionLab.stream("ses", "primary", request, []),
          Stream.runCollect,
        )
        expect(output).toEqual(events)
        yield* Stream.make(StreamEvent.finish({ reason: "unknown" })).pipe(
          SessionLab.stream("ses", "title", request, []),
          Stream.runDrain,
        )
        let tries = 0
        const send = Effect.suspend(() => (++tries === 1 ? Effect.fail("private error") : Effect.succeed({ usage })))
        yield* send.pipe(SessionLab.response("ses", "generate", request, []), Effect.retry({ times: 1 }))
      }),
    )
    const text = yield* Effect.promise(() => Bun.file(trace).text())
    expect(text).not.toContain("private")
    const rows = text
      .trim()
      .split("\n")
      .map((s): Record<string, unknown> => JSON.parse(s))
    expect(rows).toHaveLength(4)
    expect(new Set(rows.map((r) => r.requestID)).size).toBe(4)
    expect(rows[0]).toMatchObject({
      status: "completed",
      firstOutputMs: expect.any(Number),
      firstTextMs: expect.any(Number),
      usage: { input: 24, output: 5, reasoning: 2, read: 20, write: null },
      normalized: { input: 2, cache: { read: 10 }, output: 3, reasoning: 2 },
      cost: { usd: 0, source: "provider" },
    })
    expect(rows[1]).toMatchObject({ kind: "title", status: "failed", firstTextMs: null, usage: null, cost: null })
    expect(rows[2]).toMatchObject({ kind: "generate", status: "failed", usage: null })
    expect(rows[3]).toMatchObject({ kind: "generate", status: "completed", usage: { input: 24 } })
  }),
)
