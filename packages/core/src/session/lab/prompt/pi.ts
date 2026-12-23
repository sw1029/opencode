import { SystemPart } from "@opencode/ai/effect"
import { Instructions } from "../../../instructions/index.js"
import type { SessionLabPolicy } from "../../lab-policy.js"

// earendil-works/pi@58bdf0f, packages/coding-agent/src/core/system-prompt.ts.
// Adapt only tools with matching semantics. Never promote arbitrary tool descriptions into system instructions.
const contributions = new Map<string, { snippet: string; rule?: string }>([
  ["read", { snippet: "Read file contents", rule: "Use read to examine files instead of cat or sed." }],
  ["write", { snippet: "Create or overwrite files", rule: "Use write only for new files or complete rewrites." }],
  ["edit", { snippet: "Replace exact text in a file", rule: "Use edit for targeted changes." }],
  ["grep", { snippet: "Search file contents for patterns" }],
  ["glob", { snippet: "Find files by glob pattern" }],
  ["shell", { snippet: "Execute shell commands" }],
  ["execute", { snippet: "Run JavaScript in Code Mode" }],
  ["skill", { snippet: "Load a skill by ID" }],
])

const create: SessionLabPolicy.PromptFactory = (original) => ({
  combine: original.combine,
  compose(input) {
    if (input.kind !== "primary") return original.compose(input)

    // OpenCode owns the preamble and the later model identity hook. A custom system replaces
    // Pi's default preamble, tools, rules and help text, but still gets the following sections.
    const system = original.compose({ ...input, initial: [] })
    const names = new Set(input.tools.definitions.map((tool) => tool.name))
    if (!input.agent.system) {
      const snippets: string[] = []
      const rules = new Set<string>()
      if (names.has("shell") && !names.has("grep") && !names.has("glob") && !names.has("ls"))
        rules.add("Use shell for file operations like listing, searching, and finding files")
      for (const name of names) {
        const contribution = contributions.get(name)
        if (!contribution) continue
        snippets.push(`- ${name}: ${contribution.snippet}`)
        if (contribution.rule) rules.add(contribution.rule)
      }
      rules.add("Be concise in your responses")
      rules.add("Show file paths clearly when working with files")
      system.push(section("tools", `${snippets.join("\n") || "(none)"}\n\nAdditional tools may be available.`))
      system.push(section("rules", Array.from(rules, (rule) => `- ${rule}`).join("\n")))
    }

    const groups = Object.groupBy(input.initial, (entry) => {
      if (entry.key === "core/agent" || entry.key.startsWith("api/")) return "addendum"
      if (
        entry.key === "core/instructions" ||
        entry.key === "core/cwd-instructions" ||
        entry.key === "core/reference-guidance"
      )
        return "project_context"
      if (entry.key === "core/skill-guidance") return "skills"
      if (entry.key === "core/environment") return "cwd"
      return "opencode"
    })
    for (const key of ["addendum", "project_context", "skills", "cwd", "opencode"] as const) {
      const entries = groups[key]
      // OpenCode exposes permitted skill IDs through the direct skill tool. Pi reads files instead.
      if (!entries || (key === "skills" && !names.has("skill"))) continue
      system.push(section(key, Instructions.join(entries), entries))
    }
    return system
  },
})

export default create

function section(name: string, text: string, instructions?: Instructions.Rendered[]) {
  return SystemPart.make(
    `<${name}>\n${text}\n</${name}>`,
    instructions ? { metadata: { experimental: { instructions } } } : undefined,
  )
}
