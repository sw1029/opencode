export * as SessionLab from "./lab.js"

import { createHash, randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
import type { LLMRequest, StreamEvent, Usage } from "@opencode/ai/effect"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { Effect, Exit, Stream } from "effect"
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
  let firstOutputMs: number | null = null
  let firstTextMs: number | null = null
  let calls = 0
  let invalid = 0
  let usage: Usage | undefined
  let finish: string | undefined
  return {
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
          : response || finish
            ? "completed"
            : "incomplete"
      write({
        type: "request",
        sessionID,
        requestID: randomUUID(),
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
        Effect.onExit((exit) => Effect.sync(() => trace.end(exit, Exit.isSuccess(exit) ? exit.value : undefined))),
      )
    })
  }
}
