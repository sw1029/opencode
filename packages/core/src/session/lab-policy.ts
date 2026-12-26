export * as SessionLabPolicy from "./lab-policy.js"

import type { AI, SystemPart } from "@opencode/ai/effect"
import { Cause, Context, Effect, type Scope } from "effect"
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

// Bun can only include the built-in policies in a standalone binary if their import paths
// are known at build time. Source worktrees may also supply their own modules beside this file.
export const Load = Context.Reference<(url: URL) => Promise<unknown>>("@opencode/SessionLab/Load", {
  defaultValue: () => (url) => {
    if (url.pathname.endsWith("/lab/prompt/hermes.ts")) return import("./lab/prompt/hermes.js")
    if (url.pathname.endsWith("/lab/prompt/pi.ts")) return import("./lab/prompt/pi.js")
    if (url.pathname.endsWith("/lab/compaction/hermes.ts")) return import("./lab/compaction/hermes.js")
    if (url.pathname.endsWith("/lab/compaction/pi.ts")) return import("./lab/compaction/pi.js")
    return import(url.href)
  },
})

function select<T extends object, D>(
  slot: "prompt" | "compaction",
  flag: Flag.State | undefined,
  original: T,
  dependencies: D,
) {
  const variable = slot === "prompt" ? "HARNESSLAB_PROMPT" : "HARNESSLAB_COMPACTION"
  return Effect.gen(function* () {
    const name = process.env[variable] ?? "original"
    const implementation = flag?.enabled ? name : "original"
    const info = { implementation, enabled: flag?.enabled ?? false, source: flag?.source ?? "default" }
    if (implementation === "original") return { strategy: original, info }
    if (!/^[a-z][a-z0-9_-]*$/.test(implementation))
      throw new Error(`Invalid ${slot} implementation ID: ${implementation}`)
    const load = yield* Load
    const key = `${slot}/${implementation}`
    const url = new URL(`./lab/${key}.ts`, import.meta.url)
    const module = yield* Effect.promise(() =>
      load(url).catch((cause) => {
        throw new Error(
          `Cannot load lab policy ${key}. Built-in IDs: original, hermes, pi. Custom modules require a source worktree. ${cause}`,
          { cause },
        )
      }),
    )
    if (!module || typeof module !== "object" || !("default" in module) || typeof module.default !== "function")
      throw new Error(`Expected a default factory for lab policy ${key} in ${url.href}`)
    const strategy: T = module.default(original, dependencies)
    for (const method in original) {
      if (!strategy || typeof strategy[method] !== "function")
        throw new Error(`Missing method ${method} for lab policy ${key} in ${url.href}`)
    }
    return { strategy, info }
  }).pipe(
    Effect.tapCause((cause) =>
      Effect.sync(() => {
        console.error(`HarnessLab ${slot}/${process.env[variable]}: ${Cause.squash(cause)}`)
      }),
    ),
  )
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
