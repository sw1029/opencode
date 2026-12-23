import { expect, test } from "bun:test"
import { ChatCompletions } from "@opencode/ai/apis"
import { ToolDefinition } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Instructions } from "@opencode/core/instructions/index"
import { OptimizePlugin } from "@opencode/core/plugin/optimize"
import { SessionLabPolicy } from "@opencode/core/session/lab-policy"
import hermes from "@opencode/core/session/lab/prompt/hermes"
import pi from "@opencode/core/session/lab/prompt/pi"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Effect } from "effect"
import { languageModel } from "../../ai/test/lib/model"
import { withEnv } from "./fixture/env"
import { it } from "./lib/effect"

const original: SessionLabPolicy.Prompt = {
  combine: Instructions.combine,
  compose: (input) => SessionModelRequest.baseTranscript(input).system,
}

const source = (key: string, text: string) => ({ key: Instructions.Key.make(key), text })
const initial = [
  source("core/mcp-guidance", "MCP"),
  source("core/skill-guidance", "Skills"),
  source("core/instructions", "Project"),
  source("core/cwd-instructions", "Local"),
  source("core/date", "Date"),
  source("core/environment", "Environment"),
  source("core/temp-dir", "Temp"),
  source("api/context", "API"),
  source("core/agent", "Agent"),
]
function fixture(...names: string[]): SessionModelRequest.TranscriptInput {
  return {
    kind: "primary",
    agent: Agent.Info.default(Agent.defaultID),
    tools: {
      definitions: names.map((name) =>
        ToolDefinition.make({ name, description: "Untrusted description", inputSchema: { type: "object" } }),
      ),
      execute: () => Effect.die("unexpected execution"),
    },
    model: SessionRunnerModel.resolved(languageModel({ id: "test", provider: "lab", api: ChatCompletions }), {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [],
      limit: { context: 128_000, output: 8_000 },
    }),
    initial,
    messages: [],
  }
}

for (const [name, create] of Object.entries({ hermes, pi })) {
  it.effect(`loads ${name} through the prompt flag and preserves all non-primary requests`, () =>
    withEnv({ HARNESSLAB_PROMPT: name }, () =>
      Effect.gen(function* () {
        const disabled = yield* SessionLabPolicy.prompt({ enabled: false, source: "env" }, original)
        expect(disabled.strategy).toBe(original)
        const selected = yield* SessionLabPolicy.prompt({ enabled: true, source: "env" }, original)
        const input = fixture("skill", "read")
        expect(selected.strategy.combine).toBe(original.combine)
        const parts = selected.strategy.compose(input)
        expect(parts).toEqual(create(original).compose(input))
        expect(parts[0]).toEqual(original.compose(input)[0])
        expect(parts.map((p) => p.text).join("\n")).not.toContain("Untrusted description")
        for (const entry of initial) {
          const owners = parts.filter((part) => {
            const metadata = part.metadata?.experimental
            return (
              metadata &&
              typeof metadata === "object" &&
              "instructions" in metadata &&
              Array.isArray(metadata.instructions) &&
              metadata.instructions.includes(entry)
            )
          })
          expect(owners).toHaveLength(1)
          expect(owners[0].text).toContain(entry.text)
        }
        for (const kind of [undefined, "compaction", "generate"] as const) {
          const other = { ...input, kind }
          expect(selected.strategy.compose(other)).toEqual(original.compose(other))
        }
      }),
    ),
  )
}

test("Hermes orders stable, context and volatile tiers, keeping future sources in place", () => {
  const policy = hermes(original)
  const input = fixture("skill")
  const parts = policy.compose(input)
  expect(parts.slice(1).map((p) => p.text)).toEqual([
    "MCP",
    "Project\n\nLocal\n\nAPI\n\nAgent",
    "Skills\n\nDate\n\nEnvironment\n\nTemp",
  ])
  const changed = policy.compose({
    ...input,
    initial: initial.map((entry) => (entry.key === "core/date" ? source(entry.key, "Tomorrow") : entry)),
  })
  expect(changed.slice(0, -1)).toEqual(parts.slice(0, -1))
  expect(changed.at(-1)?.text).toContain("Tomorrow")
  const mixed = [initial[1], source("other/future", "Unknown"), initial[2], initial[0]]
  expect(
    policy
      .compose({ ...input, initial: mixed })
      .slice(1)
      .map((p) => p.text),
  ).toEqual(["MCP", "Unknown", "Project", "Skills"])
  expect(policy.compose(input)).toEqual(parts)
})

test("Pi builds ordered sections, adapts the skill reader and omits unlisted tools", () => {
  const policy = pi(original)
  const input = fixture("read", "skill", "plugin")
  const parts = policy
    .compose(input)
    .slice(1)
    .map((p) => p.text)
  expect(parts.map((s) => s.split("\n")[0])).toEqual([
    "<tools>",
    "<rules>",
    "<addendum>",
    "<project_context>",
    "<skills>",
    "<cwd>",
    "<opencode>",
  ])
  expect(parts[0]).toContain("- read: Read file contents")
  expect(parts[0]).not.toContain("plugin")
  expect(parts[1]).toContain("Use read")
  expect(parts[2]).toBe("<addendum>\nAPI\n\nAgent\n</addendum>")
  expect(parts[3]).toBe("<project_context>\nProject\n\nLocal\n</project_context>")
  const restricted = policy.compose(fixture("shell")).map((p) => p.text)
  expect(restricted[2]).toContain("Use shell for file operations")
  expect(restricted[2]).not.toContain("Use read")
  expect(restricted.join("\n")).not.toContain("<skills>")
  expect(policy.compose(fixture("shell", "glob"))[2].text).not.toContain("Use shell for file operations")
  expect(policy.compose(fixture())[1].text).toContain("(none)")
})

test("explicit system replaces only the default preamble and its Pi tool sections", () => {
  const input = fixture("read", "skill")
  const custom = { ...input, agent: { ...input.agent, system: "Custom" } }
  const parts = pi(original).compose(custom)
  expect(parts[0].text).toBe("Custom")
  expect(parts.slice(1)).toEqual(pi(original).compose(input).slice(3))
  const tiers = hermes(original).compose(custom)
  expect(tiers[0].text).toBe("Custom")
  expect(tiers.slice(1)).toEqual(hermes(original).compose(input).slice(1))
})

test("the host model override can replace the preamble without losing instructions or advertising hidden tools", () => {
  const input = fixture("execute")
  const project = source("core/instructions", "Project constraint")
  const catalog = source("core/codemode", "Catalog via execute")
  const request = {
    ...input,
    initial: [project, catalog],
    tools: {
      ...input.tools,
      codeModeCatalog: {
        tools: [{ type: "tool" as const, name: "read", description: "Indirect", signature: "read()" }],
      },
    },
  }
  for (const create of [hermes, pi]) {
    const [base, ...rest] = create(original).compose(request)
    expect(OptimizePlugin.apply(base.text, { id: "gpt-5" }, ["execute"])).not.toBe(base.text)
    const text = rest.map((part) => part.text).join("\n")
    expect(text).toContain(project.text)
    expect(text).toContain(catalog.text)
    expect(text).not.toContain("- read:")
  }
})
