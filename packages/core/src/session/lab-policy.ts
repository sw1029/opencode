export * as SessionLabPolicy from "./lab-policy.js"

import type { AI, SystemPart } from "@opencode/ai/effect"
import { Context, Effect, type Scope } from "effect"
import type { Bus } from "../bus.js"
import type { Flag } from "../flag.js"
import type { Instructions } from "../instructions/index.js"
import type { SessionCompaction } from "./compaction.js"
import type { SessionModelRequest } from "./model-request.js"
import type { SessionStore } from "./store.js"
import { SessionLab } from "./lab.js"

/** Pure composition is shared by the runner, generation, summaries and their size estimates. */
export interface Prompt {
  readonly combine: typeof Instructions.combine
  readonly compose: (input: SessionModelRequest.TranscriptInput) => SystemPart[]
}

export type Compaction = Pick<SessionCompaction.Interface, "estimatePrompt" | "compact" | "precompute">

export interface Dependencies {
  readonly settings: () => SessionCompaction.Settings
  readonly scope: Scope.Scope
  readonly bus: Bus.Interface
  readonly store: SessionStore.Interface
  readonly requests: SessionModelRequest.Interface
  readonly llm: AI.Interface
}

/** A selected module exports one default factory. State belongs to this Location, not the module. */
export type PromptFactory = (original: Prompt) => Prompt
export type CompactionFactory = (original: Compaction, dependencies: Dependencies) => Compaction

// Resolve beside the harness, never in the target project's working directory.
export const Load = Context.Reference<(url: URL) => Promise<unknown>>("@opencode/SessionLab/Load", {
  defaultValue: () => (url) => import(url.href),
})

function select<T extends object, D>(
  slot: "prompt" | "compaction",
  flag: Flag.State | undefined,
  original: T,
  dependencies: D,
) {
  return Effect.gen(function* () {
    const name = process.env[slot === "prompt" ? "HARNESSLAB_PROMPT" : "HARNESSLAB_COMPACTION"] ?? "original"
    const implementation = flag?.enabled ? name : "original"
    const info = { implementation, enabled: flag?.enabled ?? false, source: flag?.source ?? "default" }
    if (implementation === "original") return { strategy: original, info }
    if (!/^[a-z][a-z0-9_-]*$/.test(implementation)) throw new Error(`Invalid ${slot} implementation ID`)
    const load = yield* Load
    const url = new URL(`./lab/${slot}/${implementation}.ts`, import.meta.url)
    const module = yield* Effect.promise(() => load(url))
    if (!module || typeof module !== "object" || !("default" in module) || typeof module.default !== "function")
      throw new Error(`Expected a default factory in ${url.href}`)
    const strategy: T = module.default(original, dependencies)
    for (const key in original) {
      if (!strategy || typeof strategy[key] !== "function")
        throw new Error(`Missing ${slot} method ${key} in ${url.href}`)
    }
    return { strategy, info }
  })
}

export function prompt(flag: Flag.State | undefined, original: Prompt) {
  return select("prompt", flag, original, undefined)
}

export function compaction(flag: Flag.State, original: Compaction, dependencies: Dependencies) {
  return Effect.gen(function* () {
    const { strategy, info } = yield* select("compaction", flag, original, dependencies)
    if (!SessionLab.enabled()) return strategy
    return {
      estimatePrompt: strategy.estimatePrompt,
      compact: (trigger) =>
        Effect.suspend(() => {
          SessionLab.policy(trigger.context.session.id, "compaction", { ...info, operation: "compact" })
          return strategy.compact(trigger)
        }),
      precompute: (context, estimate) =>
        Effect.suspend(() => {
          // The load is lazy, even when tracing. Forcing it here changes the original behaviour.
          SessionLab.policy(undefined, "compaction", { ...info, operation: "precompute" })
          return strategy.precompute(context, estimate)
        }),
    } satisfies Compaction
  })
}

export function sampling() {
  const value = process.env.HARNESSLAB_SEED
  if (!value) return
  const seed = Number(value)
  if (!Number.isSafeInteger(seed) || seed < 0) throw new Error("Expected a nonnegative integer HARNESSLAB_SEED")
  return { seed }
}
