export * as SessionLab from "./lab.js"

import { createHash, randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
import type { LLMRequest, StreamEvent, StreamOptions, ToolCall, Usage } from "@opencode/ai/effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Context, Effect, Exit, Option, Stream } from "effect"
import type { Tool } from "../tool.js"
import { Token } from "../util/token.js"
import { SessionUsage } from "./usage.js"

type Costs = Parameters<typeof SessionUsage.record>[1]
type Fields = Record<string, unknown>

export const enabled = () => !!process.env.HARNESSLAB_TRACE
export const id = () => (enabled() ? randomUUID() : "")

// A local, append-only side channel. Never include request bodies, headers, native metadata or error messages.
function write(fields: Fields) {
  const file = process.env.HARNESSLAB_TRACE
  if (!file) return
  try {
    const row = {
      version: 1,
      slot: process.env.HARNESSLAB_SLOT,
      runID: process.env.HARNESSLAB_RUN_ID,
      base: process.env.HARNESSLAB_BASE,
      time: Date.now(),
      ...fields,
    }
    appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 })
  } catch {
    // An invalid trace destination must not turn a completed model request into a retry.
    console.warn("HarnessLab: cannot append measurement, trace is incomplete")
  }
}

export function compaction(sessionID: string, compactionID: string, event: string, fields?: Fields) {
  if (compactionID) write({ type: "compaction", sessionID, compactionID, event, atMs: performance.now(), ...fields })
}

export function policy(sessionID: string | undefined, kind: "primary" | "compaction", fields: Fields) {
  write({ type: "policy", sessionID, kind, ...fields })
}

type Send = { bodyHash: string | null; bytes: number | null }
const Sends = Context.Reference<Send[] | undefined>("@opencode/SessionLab/Sends", { defaultValue: () => undefined })

// Observe only requests the HTTP hook actually forwards. Never buffer a streamed body for measurement.
export function http(middleware: StreamOptions["http"]): StreamOptions["http"] {
  if (!enabled()) return middleware
  return (request, handler) => {
    const send: typeof handler = (sent) =>
      Effect.gen(function* () {
        const sends = yield* Sends
        if (sends) {
          const bytes = sent.body._tag === "Uint8Array" ? sent.body.body : undefined
          sends.push({
            bodyHash: bytes ? createHash("sha256").update(bytes).digest("hex") : null,
            bytes: bytes?.byteLength ?? null,
          })
        }
        return yield* handler(sent)
      })
    return middleware ? middleware(request, send) : send(request)
  }
}

// Local tools can finish after the provider stream. Keep their outcomes separate from proposals.
export function tool(sessionID: string, messageID: string, call: Pick<ToolCall, "id" | "name">) {
  return <E extends { _tag: string }, R>(source: Effect.Effect<Tool.NormalizedResult, E, R>) => {
    if (!enabled()) return source
    return source.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          const fields = { type: "tool", sessionID, messageID, callID: call.id, name: call.name }
          if (Exit.isFailure(exit)) {
            const reason = Option.getOrUndefined(Exit.findErrorOption(exit))?._tag
            if (
              Exit.hasInterrupts(exit) ||
              reason === "Permission.CancelledError" ||
              reason === "QuestionTool.CancelledError"
            )
              return write({ ...fields, status: "interrupted", reason })
            return write({ ...fields, status: reason === "Permission.DeclinedError" ? "denied" : "failed", reason })
          }
          const shell = call.name === "shell" ? exit.value.metadata : undefined
          const exitCode = typeof shell?.exit === "number" ? shell.exit : null
          const status =
            shell?.status === "running" ? "running" : call.name === "shell" && exitCode !== 0 ? "failed" : "completed"
          write({ ...fields, status, exitCode })
        }),
      ),
    )
  }
}

function digest(text: string) {
  return {
    hash: createHash("sha256").update(text).digest("hex"),
    chars: text.length,
    estimatedTokens: Token.estimate(text),
  }
}

// Measure the actual Core request after hooks, budget fitting and any summary nudge.
// Exclude storage IDs, which vary across runs even for the same model-visible transcript.
function describe(request: LLMRequest) {
  try {
    const system = request.system.map((part) => part.text)
    const history = request.messages.map(({ id, ...message }) => message)
    return {
      system: digest(system.join("\n\n")),
      systemParts: system.map(digest),
      history: digest(JSON.stringify(history)),
      tools: digest(JSON.stringify(request.tools)),
    }
  } catch {
    // Opaque provider values may not be JSON-serializable.
    return null
  }
}

function usageFields(usage: Usage | undefined, costs: Costs) {
  if (!usage) return { usage: null, normalized: null, cost: null }
  const normalized = SessionUsage.record(usage, costs)
  return {
    usage: {
      input: usage.inputTokens ?? null,
      output: usage.outputTokens ?? null,
      total: usage.totalTokens ?? null,
      fresh: usage.nonCachedInputTokens ?? null,
      read: usage.cacheReadInputTokens ?? null,
      write: usage.cacheWriteInputTokens ?? null,
      reasoning: usage.reasoningTokens ?? null,
      context: usage.contextTokens ?? null,
    },
    normalized: normalized.tokens,
    cost: usage.cost ?? (costs.length ? { source: "catalog", usd: normalized.cost } : null),
  }
}

function attempt(sessionID: string, kind: SessionRequestKind, request: LLMRequest, costs: Costs, fields?: Fields) {
  const started = performance.now()
  const requestID = randomUUID()
  const http: Send[] = []
  write({ type: "request-start", requestID, sessionID, kind, ...fields })
  let firstOutputMs: number | null = null
  let firstTextMs: number | null = null
  let calls = 0
  let invalid = 0
  let usage: Usage | undefined
  let finish: string | undefined
  return {
    http,
    observe<A extends StreamEvent>(event: A) {
      if (event.type === "finish") {
        usage = event.usage
        finish = event.reason
      }
      if (event.type === "tool-call") calls++
      if (event.type === "tool-input-error") invalid++
      if (firstTextMs === null && (event.type === "text-delta" || event.type === "text-end") && event.text?.trim())
        firstTextMs = performance.now() - started
      if (
        firstOutputMs === null &&
        (firstTextMs !== null ||
          event.type === "text-start" ||
          event.type === "reasoning-start" ||
          event.type === "reasoning-delta" ||
          event.type === "tool-input-start" ||
          calls ||
          invalid)
      )
        firstOutputMs = firstTextMs ?? performance.now() - started
      return event
    },
    end(
      exit: Exit.Exit<unknown, unknown>,
      response?: { readonly usage?: Usage; readonly finish?: { readonly reason: string } },
    ) {
      const durationMs = performance.now() - started
      finish ??= response?.finish?.reason
      const failed = finish === "error" || finish === "unknown" || finish === "content-filter"
      const status = Exit.hasInterrupts(exit)
        ? "interrupted"
        : Exit.isFailure(exit) || failed
          ? "failed"
          : finish === "length"
            ? "truncated"
            : response || finish
              ? "completed"
              : "incomplete"
      write({
        type: "request",
        sessionID,
        requestID,
        http,
        kind,
        ...fields,
        provider: request.model.provider,
        model: request.model.id,
        seed: request.seed ?? request.model.options?.seed ?? null,
        maxTokens: request.maxTokens ?? request.model.options?.maxTokens ?? null,
        temperature: request.temperature ?? request.model.options?.temperature ?? null,
        topP: request.topP ?? request.model.options?.topP ?? null,
        topK: request.topK ?? request.model.options?.topK ?? null,
        started,
        durationMs,
        firstOutputMs,
        firstTextMs,
        calls,
        invalid,
        status,
        finish,
        input: describe(request),
        ...usageFields(response?.usage ?? usage, costs),
      })
    },
  }
}

// Allocate state at execution, not construction. A retry can execute the same Effect again.
export function stream(
  sessionID: string,
  kind: SessionRequestKind,
  request: LLMRequest,
  costs: Costs,
  fields?: Fields,
) {
  return <A extends StreamEvent, E, R>(source: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> => {
    if (!enabled()) return source
    return Stream.suspend(() => {
      const trace = attempt(sessionID, kind, request, costs, fields)
      return source.pipe(
        Stream.provideService(Sends, trace.http),
        Stream.map(trace.observe),
        Stream.onExit((exit) => Effect.sync(() => trace.end(exit))),
      )
    })
  }
}

export function response(
  sessionID: string,
  kind: SessionRequestKind,
  request: LLMRequest,
  costs: Costs,
  fields?: Fields,
) {
  return <A extends { readonly usage?: Usage }, E, R>(source: Effect.Effect<A, E, R>) => {
    if (!enabled()) return source
    return Effect.suspend(() => {
      const trace = attempt(sessionID, kind, request, costs, fields)
      return source.pipe(
        Effect.provideService(Sends, trace.http),
        Effect.onExit((exit) => Effect.sync(() => trace.end(exit, Exit.isSuccess(exit) ? exit.value : undefined))),
      )
    })
  }
}
