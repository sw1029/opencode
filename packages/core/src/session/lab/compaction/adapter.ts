import { createHash } from "node:crypto"
import { SystemPart, type Message } from "@opencode/ai/effect"
import type { SessionError } from "@opencode/schema/session-error"
import { Clock, Effect, Exit, Fiber, Result, Schema, Scope, Stream } from "effect"
import { Token } from "../../../util/token.js"
import { SessionCompaction } from "../../compaction.js"
import type { SessionContext } from "../../context.js"
import { SessionEvent } from "../../event.js"
import { SessionHistory } from "../../history.js"
import { SessionLab } from "../../lab.js"
import type { SessionLabPolicy } from "../../lab-policy.js"
import { SessionMessage } from "../../message.js"
import { SessionRecentText } from "../../recent-text.js"
import { SessionRunnerRetry } from "../../runner/retry.js"
import { toLLMMessages } from "../../runner/to-llm-message.js"
import { toSessionError } from "../../to-session-error.js"
import { SessionUsage } from "../../usage.js"

export interface Pressure {
  tokens: number
  threshold: number
  due: boolean
  prepare?: boolean
}

export interface Input {
  context: SessionContext.Loaded
  // Previous completed checkpoint (without any rendered recent text in summary)
  previous?: SessionMessage.CompactionCompleted
  // Restored previous retained range + new messages. No compaction rows, no system rows.
  messages: readonly SessionMessage.Info[]
  reason: SessionCompaction.Trigger["reason"]
  pressure: Pressure
}

export interface Plan {
  keepID?: SessionMessage.ID
  requests: readonly { system: string; messages: Message[] }[]
  finish: (summaries: string[]) => { text: string; metadata?: Record<string, unknown> }
}

export interface Policy {
  name: "hermes" | "pi"
  pressure: (
    context: SessionContext.Loaded,
    estimate: SessionCompaction.Estimate,
    prompt?: SessionLabPolicy.Prompt,
  ) => Pressure
  plan: (input: Input) => Plan | undefined
}

// Both policies expand stored messages into multiple rows. Never cut in the middle
// of newly delivered prompts that still need their first reply.
export function retainedStart(input: Input, start: number, find: (id: SessionMessage.ID) => number) {
  if (input.reason === "manual") return start
  const pending = input.messages[SessionRecentText.pendingStart(input.messages)]
  if (!pending) return start
  const index = find(pending.id)
  return index < 0 ? start : Math.min(index, start)
}

type ResultWindow = ReturnType<Plan["finish"]>
type Run = {
  id: string
  background: boolean
  spent?: SessionUsage.Recorded
}
type Held = {
  run: Run
  keepID: SessionMessage.ID
  prefix: string
  fiber: Fiber.Fiber<ResultWindow, SessionError.Error>
}

const failure = (message: string): SessionError.Error => ({ type: "compaction.failed", message })

const estimateMessages = (messages: readonly Message[]) =>
  messages.reduce(
    (total, message) => total + message.content.reduce((n, part) => n + SessionCompaction.estimatePart(part), 0),
    0,
  )

// Validate the covered prefix, not the current cut. Appended turns stay outside a prepared summary.
function prefix(input: Input, keepID: SessionMessage.ID) {
  const cut = input.messages.findIndex((m) => m.id === keepID)
  if (cut < 0) return
  const { model, initial, agent } = input.context
  const digest = createHash("sha256").update(
    JSON.stringify([
      model.ref,
      model.credentialID,
      model.limit,
      agent.id,
      initial,
      input.previous?.id,
      input.pressure.threshold,
    ]),
  )
  for (let i = 0; i < cut; i++) digest.update(JSON.stringify(input.messages[i]))
  return digest.digest("hex")
}

// Compare the actual OpenCode textual checkpoint (including its tags and serialized tail)
// against the old transcript. Looking only at the LLM summary would miss a growing tail.
function shrinks(input: Input, plan: Pick<Plan, "keepID">, result: ResultWindow) {
  const { context, messages } = input
  const cut = plan.keepID ? messages.findIndex((m) => m.id === plan.keepID) : messages.length
  if (cut < 0 || !result.text.trim()) return false
  const kept = messages.slice(cut)
  const pending = input.reason === "manual" ? kept.length : SessionRecentText.pendingStart(kept)
  const recent = SessionRecentText.render(kept, pending)
  const checkpoint: SessionMessage.CompactionCompleted = {
    id: messages[0].id,
    time: { created: messages[0].time.created },
    type: "compaction",
    status: "completed",
    reason: input.reason === "manual" ? "manual" : "auto",
    summary: result.text,
    metadata: { ...result.metadata, recent },
  }
  const estimate = (items: readonly SessionMessage.Info[]) =>
    estimateMessages(
      toLLMMessages(
        items,
        context.model.ref,
        context.model.model.api.metadataKey,
        context.attachmentPaths,
        context.model.credentialID,
      ),
    )
  const active = kept.slice(pending).filter((m) => m.type === "user")
  return estimate([checkpoint, ...active]) < estimate(context.messages)
}

export function adapter(policy: Policy): SessionLabPolicy.CompactionFactory {
  return (original, deps) => {
    const { bus, scope, store, requests, llm } = deps
    const prepared = new Map<string, Held>()
    let registered = false

    const read = Effect.fnUntraced(function* (
      context: SessionContext.Loaded,
      reason: Input["reason"],
      pressure: Pressure,
    ) {
      const first = context.messages[0]
      const previous = first?.type === "compaction" && first.status === "completed" ? first : undefined
      const keepID = previous?.metadata?.keepID
      const rows: SessionMessage.Info[] = []
      // Restore original rows behind the textual history. Pending users already
      // replayed alongside the checkpoint must not be counted a second time.
      if (previous && Schema.is(SessionMessage.ID)(keepID)) {
        const current = new Set(context.messages.map((message) => message.id))
        let cursor = previous.id
        while (true) {
          const page = yield* store
            .messages({
              sessionID: context.session.id,
              order: "desc",
              cursor: { id: cursor, direction: "next" },
              limit: 64,
            })
            .pipe(Effect.mapError(toSessionError))
          const index = page.findIndex((m) => m.id === keepID)
          const batch = index >= 0 ? page.slice(0, index + 1) : page
          rows.push(...batch.filter((message) => !current.has(message.id)))
          if (index >= 0) break
          if (page.length < 64) return yield* Effect.fail(failure("The retained checkpoint boundary is missing"))
          cursor = page[page.length - 1].id
        }
        rows.reverse()
      }
      const messages = rows.concat(context.messages).filter((m) => m.type !== "system" && m.type !== "compaction")
      return { context, reason, pressure, previous, messages } satisfies Input
    })

    const summarize = Effect.fnUntraced(function* (
      context: SessionContext.Loaded,
      plan: Plan,
      run: Run,
    ): Effect.fn.Return<ResultWindow, SessionError.Error> {
      const sessionID = context.session.id
      const fields = { compactionID: run.id, background: run.background }
      const record = (usage: SessionUsage.Recorded) => {
        run.spent = run.spent ? SessionUsage.add(run.spent, usage) : usage
        return bus.publish(SessionEvent.UsageRecorded, { sessionID, source: "compaction", ...usage })
      }
      const summaries: string[] = []
      const metadata: Record<string, unknown> = {}
      for (const part of plan.requests) {
        const request = yield* requests.compaction({
          session: context.session,
          agent: context.agent.id,
          model: context.model,
          system: [SystemPart.make(part.system)],
          messages: part.messages,
          inputTokens: { measured: 0, estimated: Token.estimate(part.system) + estimateMessages(part.messages) },
        })
        const supplied = request.event.result
        if (supplied) {
          const tokens = supplied.tokens
          const cost = tokens && SessionUsage.calculateCost(context.model.cost, tokens)
          if (tokens && cost !== undefined) yield* record({ tokens, cost })
          SessionLab.compaction(sessionID, run.id, "hook", {
            background: run.background,
            tokens: tokens ?? null,
            cost: cost ?? null,
          })
          // The hook saw this segment only. A provider window cannot stand in for
          // the other segments or the retained tail. Let the plan join text results.
          if (supplied.native || !supplied.summary.trim())
            return yield* Effect.fail(failure("Expected a text summary for the selected segment"))
          Object.assign(metadata, supplied.metadata)
          summaries.push(supplied.summary)
          continue
        }
        // A model optimization hook can replace system[0]. Keep the host's transform
        // and ensure the dedicated summarizer instruction still follows it.
        const system = request.request.system
        const outgoing = system.some((p) => p.text.includes(part.system))
          ? request.request
          : { ...request.request, system: [...system, SystemPart.make(part.system)] }
        const retry = yield* SessionRunnerRetry.policy(sessionID)
        while (true) {
          let text = ""
          let finish: string | undefined
          let tool = false
          const stream = llm.stream(outgoing, request.options).pipe(
            SessionLab.stream(sessionID, "compaction", outgoing, context.model.cost, {
              ...fields,
              part: summaries.length,
            }),
          )
          const attempt = yield* Effect.result(
            (request.context ? Stream.provideContext(stream, request.context) : stream).pipe(
              Stream.runForEach((event) => {
                if (
                  event.type === "tool-call" ||
                  event.type === "tool-input-start" ||
                  event.type === "tool-input-error"
                )
                  tool = true
                if (event.type === "text-delta") text += event.text
                if (event.type === "finish") {
                  finish = event.reason
                  if (event.usage) return record(SessionUsage.record(event.usage, context.model.cost))
                }
                return Effect.void
              }),
            ),
          )
          if (Result.isSuccess(attempt)) {
            if (tool || finish !== "stop" || !text.trim())
              return yield* Effect.fail(failure("Expected a complete text summary without tool calls"))
            summaries.push(text.trim())
            break
          }
          const cause = attempt.failure
          const error = toSessionError(cause)
          const decision = yield* retry({
            cause,
            error,
            agent: context.agent.id,
            model: context.model.ref,
            hook: request.retry,
            retry: cause.isRetryable,
          })
          if (!decision.retry) return yield* Effect.fail(error)
          yield* Effect.sleep(decision.delay)
        }
      }
      const result = plan.finish(summaries)
      return {
        text: result.text,
        metadata: { ...metadata, ...result.metadata, ...(plan.keepID ? { keepID: plan.keepID } : {}) },
      }
    })

    const delegate = (context: SessionContext.Loaded) => {
      const first = context.messages[0]
      return (
        context.model.compaction?.type === "native" ||
        context.messages.some(SessionHistory.isNativeCompaction) ||
        (first?.type === "compaction" &&
          first.status === "completed" &&
          !first.metadata?.keepID &&
          !!SessionRecentText.kept(first))
      )
    }

    const discard = (sessionID: string, held: Held, reason: string) => {
      prepared.delete(sessionID)
      SessionLab.compaction(sessionID, held.run.id, "discarded", { reason })
      return Fiber.interrupt(held.fiber)
    }

    const precompute = Effect.fnUntraced(function* <E>(
      load: Effect.Effect<SessionContext.Loaded, E>,
      given?: SessionCompaction.Estimate,
    ) {
      const settings = deps.settings()
      if (policy.name !== "hermes" || !settings.auto || !settings.background) return
      const context = yield* load
      if (delegate(context)) return
      const pressure = policy.pressure(context, given ?? original.estimatePrompt(context), requests.prompt)
      if (!pressure.prepare) return
      const sessionID = context.session.id
      const loaded = yield* Effect.result(read(context, "auto", pressure))
      if (Result.isFailure(loaded)) return
      const input = loaded.success
      const held = prepared.get(sessionID)
      if (held) {
        if (prefix(input, held.keepID) === held.prefix) return
        yield* discard(sessionID, held, "prefix changed")
      }
      const plan = policy.plan(input)
      if (!plan?.keepID) return
      const key = prefix(input, plan.keepID)
      if (!key) return
      if (!registered) {
        registered = true
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            prepared.forEach(({ run, fiber }, id) => {
              if (fiber.pollUnsafe()?._tag === "Success") SessionLab.compaction(id, run.id, "unused")
            })
            prepared.clear()
          }),
        )
      }
      const run: Run = { id: SessionLab.id(), background: true }
      SessionLab.compaction(sessionID, run.id, "started", { background: true, reason: "auto", ...pressure })
      const fiber = yield* summarize(context, plan, run).pipe(Effect.forkIn(scope))
      fiber.addObserver((exit) =>
        SessionLab.compaction(
          sessionID,
          run.id,
          Exit.isSuccess(exit) ? "ready" : Exit.hasInterrupts(exit) ? "interrupted" : "failed",
          { background: true },
        ),
      )
      prepared.set(sessionID, { run, keepID: plan.keepID, prefix: key, fiber })
    })

    const compact = Effect.fnUntraced(function* (
      trigger: SessionCompaction.Trigger,
    ): Effect.fn.Return<SessionCompaction.Outcome> {
      const { context, reason } = trigger
      const sessionID = context.session.id
      const settings = deps.settings()
      const held = prepared.get(sessionID)
      if (delegate(context)) {
        if (held) yield* discard(sessionID, held, "incompatible checkpoint")
        SessionLab.compaction(sessionID, SessionLab.id(), "delegated", { reason })
        return yield* original.compact(trigger)
      }
      const estimate = (reason !== "manual" && trigger.estimate) || original.estimatePrompt(context)
      const pressure = policy.pressure(context, estimate, requests.prompt)
      const run: Run = { id: SessionLab.id(), background: false }
      const skip = (skipReason: string) => {
        SessionLab.compaction(sessionID, run.id, "skipped", { reason, skipReason, ...pressure })
        return { status: "skipped" as const }
      }
      const last = context.messages.at(-1)
      if (reason !== "manual" && !settings.auto) {
        if (held) yield* discard(sessionID, held, "disabled")
        return skip("disabled")
      }
      if (reason === "auto" && !pressure.due) return skip("not-due")
      if (reason === "auto" && last?.type === "compaction" && last.status === "completed") return skip("checkpoint")

      const loaded = yield* Effect.result(read(context, reason, pressure))
      const input = Result.isSuccess(loaded) ? loaded.success : undefined
      const match =
        held && input && reason !== "overflow" && settings.background && prefix(input, held.keepID) === held.prefix
      if (held && !match) yield* discard(sessionID, held, "stale or forced")
      const plan = input && !match ? policy.plan(input) : undefined
      if (input && !plan && !match && reason === "auto") return skip("no-cut")
      const why = reason === "manual" ? "manual" : "auto"
      const failed = (error: SessionError.Error) =>
        Effect.gen(function* () {
          if (error.type !== "compaction.interrupted")
            SessionLab.compaction(sessionID, run.id, "failed", { error: error.type, background: false })
          yield* bus.publish(SessionEvent.Compaction.Failed, {
            sessionID,
            reason: why,
            inputID: reason === "manual" ? trigger.inputID : undefined,
            error,
            ...run.spent,
          })
          return { status: "failed" as const, error }
        })

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          SessionLab.compaction(sessionID, run.id, "started", { reason, background: false, ...pressure })
          if (reason !== "manual") yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "auto" })
          if (Result.isFailure(loaded)) return yield* failed(loaded.failure)
          const current = loaded.success
          let adoptedID: string | undefined
          const generate = Effect.gen(function* () {
            if (match && held) {
              prepared.delete(sessionID)
              const start = yield* Clock.currentTimeMillis
              const pending = !held.fiber.pollUnsafe()
              const exit = yield* Fiber.await(held.fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(held.fiber)))
              const waitMs = (yield* Clock.currentTimeMillis) - start
              SessionLab.compaction(sessionID, held.run.id, "waited", {
                foregroundID: run.id,
                pending,
                waitMs,
                failed: Exit.isFailure(exit),
              })
              if (Exit.isSuccess(exit) && shrinks(current, held, exit.value)) {
                adoptedID = held.run.id
                run.spent = held.run.spent
                return exit.value
              }
              SessionLab.compaction(sessionID, held.run.id, "discarded", { reason: "failed or no progress" })
            }

            const fresh = match ? policy.plan(current) : plan
            if (!fresh)
              return yield* Effect.fail<SessionError.Error>({
                type: "compaction.unavailable",
                message: "Nothing to compact yet",
              })
            const result = yield* summarize(context, fresh, run)
            if (!shrinks(current, fresh, result))
              return yield* Effect.fail(failure("Checkpoint would not shrink the conversation"))
            return result
          })
          const outcome = yield* restore(
            generate.pipe(
              Effect.catchDefect(() => Effect.fail(failure("Unexpected compaction or hook failure"))),
              Effect.result,
            ),
          ).pipe(
            Effect.onInterrupt(() => {
              SessionLab.compaction(sessionID, run.id, "interrupted", { background: false })
              return reason === "manual"
                ? Effect.void
                : failed({ type: "compaction.interrupted", message: "Compaction was interrupted" }).pipe(Effect.asVoid)
            }),
          )
          if (Result.isFailure(outcome)) return yield* failed(outcome.failure)
          const { text, metadata } = outcome.success
          yield* bus.publish(
            SessionEvent.Compaction.Ended,
            {
              sessionID,
              reason: why,
              model: context.model.ref,
              credentialID: context.model.credentialID,
              text,
              ...run.spent,
            },
            { metadata },
          )
          if (adoptedID) SessionLab.compaction(sessionID, adoptedID, "adopted", { foregroundID: run.id })
          SessionLab.compaction(sessionID, run.id, "completed", {
            background: false,
            adoptedID: adoptedID ?? null,
            summaryTokensEstimate: Token.estimate(text),
          })
          return { status: "completed" as const }
        }),
      )
    })
    // The runner uses this estimate for maxTokens too. Only the compression decision is policy-specific.
    return { estimatePrompt: original.estimatePrompt, compact, precompute }
  }
}
